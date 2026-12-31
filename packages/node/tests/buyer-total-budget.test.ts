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
  /** What the finalized block says of a channel, where the latest one says something else. */
  let finalized: Map<string, Partial<ChannelInfo>>;
  /** The time of the block read, in seconds. */
  let blockTime: () => number;
  /** Runs before each chain read of a channel. */
  let beforeRead: (channelId: string) => Promise<void> | void;
  const wallet = Wallet.createRandom();
  const identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet };
  const conn = { send: vi.fn(), sendControlFrame: vi.fn() } as unknown as Parameters<BuyerPaymentNegotiator['applyExternalSpendingAuth']>[1] & Record<'send' | 'sendControlFrame', ReturnType<typeof vi.fn>>;
  const mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;

  const chainReader = (read: (channelId: string, blockNumber?: number) => Promise<ChannelInfo>) => ({
    getSession: read,
    getFinalizedBlock: async () => ({ number: 1, timeSec: blockTime() }),
  });

  /** A buyer process on the same store: calling it again is a restart. */
  function startBuyer(overrides: Partial<BuyerPaymentConfig> = {}): void {
    manager = newBuyer(store, overrides);
  }

  function newBuyer(channelStore: ChannelStore, overrides: Partial<BuyerPaymentConfig> = {}): BuyerPaymentManager {
    const buyer = new BuyerPaymentManager(identity as never, {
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
    }, channelStore);
    vi.spyOn(buyer, 'getBalance').mockImplementation(() => deposits());
    // Optional, so that these tests run (and fail) on a buyer without the setting.
    buyer.setChannelReader?.(chainReader(async (channelId, blockNumber) => {
      await beforeRead(channelId);
      const channel = (blockNumber === undefined ? undefined : finalized.get(channelId)) ?? chain.get(channelId);
      if (!channel) throw new Error('RPC unavailable');
      return { buyer: wallet.address, seller: `0x${'22'.repeat(20)}`, deposit: STEP, settled: 0n, ...channel } as ChannelInfo;
    }));
    return buyer;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'buyer-total-budget-'));
    store = new ChannelStore(dir);
    sent = [];
    chain = new Map();
    finalized = new Map();
    deposits = async () => ({ available: 100_000_000n, reserved: 0n });
    beforeRead = () => {};
    blockTime = () => Math.floor(Date.now() / 1000);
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
  const prompt = (seller: string, channelId: string, amount: bigint, deposit = STEP): Promise<void> => manager.handleNeedAuth(seller, {
    channelId, requiredCumulativeAmount: amount.toString(), currentAcceptedCumulative: '0', deposit: deposit.toString(),
  }, mux);

  /** A promise and the function that resolves it. */
  function gate(): { opened: Promise<void>; open: () => void } {
    let open = (): void => {};
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { opened, open };
  }

  /** Runs `attempt`, which must be refused for the budget with nothing sent. */
  async function expectRefused(attempt: () => Promise<unknown>, code = 'buyer-budget-too-low'): Promise<void> {
    const before = sent.length;
    const frames = conn.send.mock.calls.length + conn.sendControlFrame.mock.calls.length;
    await expect(attempt()).rejects.toMatchObject({ code });
    expect(sent).toHaveLength(before);
    // A payment signed elsewhere is sent over the connection itself.
    expect(conn.send.mock.calls.length + conn.sendControlFrame.mock.calls.length).toBe(frames);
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

  describe('with two buyers of the wallet that share a data directory', () => {
    let otherStore: ChannelStore;
    let buyers: BuyerPaymentManager[];
    const start = (overrides: Partial<BuyerPaymentConfig> = {}): void => { buyers = [store, otherStore].map((each) => newBuyer(each, overrides)); };
    beforeEach(() => {
      // As in another process: a connection of its own.
      otherStore = new ChannelStore(dir);
      start();
    });
    afterEach(() => { otherStore.close(); });

    /** What the stored channels cost together. */
    const total = (field: 'reserveMaxAmount' | 'authMax'): bigint => store.getBuyerPaymentChannels(wallet.address).reduce((sum, row) => sum + BigInt(row[field] ?? '0'), 0n);

    it('opens no more than the cap when both open a channel at once', async () => {
      const sellers = [SELLER_A, SELLER_B];
      const outcomes = await Promise.allSettled(buyers.map((buyer, i) => buyer.authorizeSpending(sellers[i]!, mux, 10_000n, STEP)));
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toMatchObject([{ reason: { code: 'buyer-budget-too-low' } }]);
      expect(sent).toHaveLength(1);
      expect(total('reserveMaxAmount')).toBe(STEP);

      // The one refused has nothing to recover with that seller, and opens with what is left.
      const loser = outcomes.findIndex((outcome) => outcome.status === 'rejected');
      expect(buyers[loser]!.hasPendingReserveAuth(sellers[loser]!)).toBe(false);
      await buyers[loser]!.authorizeSpending(sellers[loser]!, mux, 10_000n, CAP - STEP);
      expect(total('reserveMaxAmount')).toBe(CAP);
    });

    it('tops up no further than the cap when both top up at once', async () => {
      start({ maxTotalBudgetUsdc: 3n * STEP });
      const sellers = [SELLER_A, SELLER_B];
      for (const [i, buyer] of buyers.entries()) await buyer.authorizeSpending(sellers[i]!, mux, 10_000n, STEP);
      const outcomes = await Promise.allSettled(buyers.map((buyer, i) => buyer.topUpReserve(sellers[i]!, mux)));
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(sent).toHaveLength(3);
      expect(total('reserveMaxAmount')).toBe(3n * STEP);
    });

    it('signs no spend past the cap when both sellers ask at once', async () => {
      start({ maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: 400_000n });
      const sellers = [SELLER_A, SELLER_B];
      const ids: string[] = [];
      for (const [i, buyer] of buyers.entries()) {
        ids.push(await buyer.authorizeSpending(sellers[i]!, mux, 10_000n, 400_000n));
        await buyer.handleAuthAck(sellers[i]!, { channelId: ids[i]! });
      }
      start({ maxReserveAmountUsdc: 400_000n });
      sent = [];
      const ask = (i: number): Promise<void> => buyers[i]!.handleNeedAuth(sellers[i]!, {
        channelId: ids[i]!, requiredCumulativeAmount: '350000', currentAcceptedCumulative: '0', deposit: '400000',
      }, mux);
      const outcomes = await Promise.allSettled([ask(0), ask(1)]);
      expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['350000']);
      expect(total('authMax')).toBe(350_000n);
      // Asked again, the one refused signs what is left.
      await ask(outcomes.findIndex((outcome) => outcome.status === 'rejected'));
      expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['350000', '150000']);
      expect(total('authMax')).toBe(CAP);
    });

    it('opens one video of two that the cap does not hold together', async () => {
      const price = 2_000_000n;
      start({ maxTotalBudgetUsdc: price, maxReserveAmountUsdc: 1_000_000n });
      const outcomes = await Promise.allSettled(buyers.map((buyer, i) => {
        buyer.trackRequestBilling(`video-${i}`, videoCreate(price));
        return buyer.openOneOffChannel(SELLER_B, `video-${i}`, computeOneOffChannelPlan(price, 1_000_000n, 6_500n), mux);
      }));
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(sent.map((auth) => auth.reserveBatch?.maxAmount)).toEqual([price.toString()]);
      expect(total('reserveMaxAmount')).toBe(price);
    });

    /** Runs `meanwhile` once in the other process, right before `each` next writes a channel. A plain write waits for nothing. */
    const beforeNextWrite = (each: ChannelStore, meanwhile: () => Promise<unknown> | void): void => {
      const commit = each.commitAuthorization.bind(each);
      const upsert = each.upsertChannel.bind(each);
      let done = false;
      const once = (): Promise<unknown> | void => (done ? undefined : (done = true, meanwhile()));
      vi.spyOn(each, 'commitAuthorization').mockImplementation((async (...args: Parameters<typeof commit>) => { await once(); commit(...args); }) as never);
      vi.spyOn(each, 'upsertChannel').mockImplementation((...args) => { void once(); upsert(...args); });
    };
    /** Runs `step` of the first buyer with the row of A as it was before `meanwhile`, which the other buyer does first. */
    const raced = async <T>(meanwhile: () => Promise<unknown> | void, step: () => T): Promise<Awaited<T>> => {
      const before = store.getActiveChannelByPeerAndBuyer(SELLER_A, 'buyer', wallet.address);
      await meanwhile();
      vi.spyOn(store, 'getActiveChannelByPeerAndBuyer').mockReturnValueOnce(before);
      return await step();
    };

    describe('and hold channels from before the cap', () => {
      let a: string;
      let b: string;
      /** All that belongs to the spend signed on A. */
      const spendOnA = (): object => {
        const row = store.getChannel(a)!;
        return {
          totals: store.getServiceTotals(a).map(({ updatedAt: _, ...total }) => total),
          ...Object.fromEntries((['authMax', 'latestBuyerSig', 'latestSpendingAuthSig', 'latestMetadata', 'requestCount', 'tokensDelivered', 'previousConsumption', 'workerCreditDue'] as const).map((key) => [key, row[key]])),
        };
      };
      /** The other buyer signs 350,000 for one request on A. */
      const spendOnAElsewhere = async (): Promise<object> => {
        buyers[1]!.recordDeliveredResponse(SELLER_A, 'served', { costUsdc: 350_000n, service: 'chat-model', usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 20 } } as never);
        const { payload } = await buyers[1]!.signPerRequestAuth(SELLER_A, { requestId: 'served', service: 'chat-model', inputBytes: new Uint8Array(), outputBytes: new Uint8Array() } as never);
        sent.push(payload);
        expect(store.getChannel(a)?.authMax).toBe('350000');
        return spendOnA();
      };
      const expectNoMoreThanLeftForB = async (): Promise<void> => {
        startBuyer({ maxReserveAmountUsdc: 400_000n });
        await prompt(SELLER_B, b, 350_000n, 400_000n);
        expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['350000', '150000']);
      };

      beforeEach(async () => {
        startBuyer({ maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: 400_000n });
        a = await open(SELLER_A, 400_000n);
        b = await open(SELLER_B, 400_000n);
        start({ maxReserveAmountUsdc: 400_000n });
        sent = [];
      });

      it('keeps a spend the other signed while one stores what the chain reserved', async () => {
        let signed = {};
        await raced(async () => { signed = await spendOnAElsewhere(); }, () => buyers[0]!.reconcileReserveAmount(SELLER_A, 600_000n));
        expect(spendOnA()).toEqual(signed);
        expect(store.getServiceTotals(a).length).toBeGreaterThan(0);
        expect(store.getChannel(a)).toMatchObject({ confirmedReserveAmount: '600000', highestReserveAmount: '600000' });
        await expectNoMoreThanLeftForB();
      });

      it('keeps a spend the other signed, or a retirement, while one counts the tokens of a response', async () => {
        const stale = store.getChannel(a)!;
        const signed = await spendOnAElsewhere();
        vi.spyOn(store, 'getActiveChannelByPeerAndBuyer').mockReturnValueOnce(stale);
        buyers[0]!.recordAndPersistTokens(SELLER_A, 5, 5);
        expect(spendOnA()).toEqual({ ...signed, tokensDelivered: '5', previousConsumption: '5' });

        otherStore.updateChannelStatus(a, CHANNEL_STATUS.SETTLED, '350000');
        vi.spyOn(store, 'getActiveChannelByPeerAndBuyer').mockReturnValueOnce(stale);
        buyers[0]!.recordAndPersistTokens(SELLER_A, 5, 5);
        expect(store.getChannel(a)).toMatchObject({ status: CHANNEL_STATUS.SETTLED, settledAmount: '350000' });
        await expectNoMoreThanLeftForB();
      });
    });

    describe('and write the same channel', () => {
      beforeEach(() => { start({ maxReserveAmountUsdc: 200_000n }); });
      const openA = async (reserve: bigint): Promise<string> => {
        const channelId = await buyers[0]!.authorizeSpending(SELLER_A, mux, 10_000n, reserve, { inputUsdPerMillion: 3, outputUsdPerMillion: 15 });
        buyers[1] = newBuyer(otherStore, { maxReserveAmountUsdc: 200_000n });
        return channelId;
      };
      const ask = (buyer: BuyerPaymentManager, channelId: string, amount: bigint, deposit: bigint): Promise<void> => buyer.handleNeedAuth(SELLER_A, {
        channelId, requiredCumulativeAmount: amount.toString(), currentAcceptedCumulative: '0', deposit: deposit.toString(),
      }, mux);

      const signed = (channelId: string): object => {
        const { authMax, latestSpendingAuthSig, latestMetadata, workerCreditDue, requestCount } = store.getChannel(channelId)!;
        return { authMax, latestSpendingAuthSig, latestMetadata, workerCreditDue, requestCount, totals: store.getServiceTotals(channelId).map((total) => total.cumulativeAmount) };
      };
      const signWorkerAnswer = async (channelId: string): Promise<object> => {
        const worker = buyers[1]!;
        worker.recordWorkerAttribution(SELLER_A, 'work', `0x${'12'.repeat(20)}`);
        worker.recordDeliveredResponse(SELLER_A, 'work', { costUsdc: 9_000n } as never);
        worker.recordWorkerDelivery(SELLER_A, 'work', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n } as never);
        await worker.signPerRequestAuth(SELLER_A, {
          requestId: 'work', service: 'chat-model', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(),
          sellerClaimedCost: 9_000n, reportedInputTokens: 1000n, reportedOutputTokens: 400n,
        } as never);
        return signed(channelId);
      };

      it.each(['a chain read', 'a token count'])('keep a confirmation through %s of the other', async (write) => {
        const channelId = await openA(300_000n);
        await raced(async () => {
          await buyers[1]!.handleAuthAck(SELLER_A, { channelId });
          await ask(buyers[1]!, channelId, 100_000n, 300_000n);
        }, () => (write === 'a chain read' ? buyers[0]!.reconcileReserveAmount(SELLER_A, 0n) : buyers[0]!.recordAndPersistTokens(SELLER_A, 5, 6)));
        expect(store.getChannel(channelId)).toMatchObject({ authMax: '100000', confirmedReserveAmount: '300000', reserveAuthPending: false });
        expect(buyers[0]!.getActiveSession(SELLER_A)?.sessionId).toBe(channelId);
        expect([buyers[0]!.isLockConfirmed(SELLER_A), buyers[0]!.getReserveCeiling(SELLER_A), buyers[0]!.getCumulativeAmount(SELLER_A)]).toEqual([true, 300_000n, 100_000n]);

        // So a wrong read that the channel is missing frees nothing, however late.
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5_000_000 });
        chain.set(channelId, NO_CHANNEL);
        buyers[0]!.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
        expect(await buyers[0]!.reserveBudgetLeft()).toBe(CAP - 300_000n);
      });

      it.each(['a token count', 'an AuthAck', 'a chain read', 'a replay', 'a replay of the opening'])('keep a pending top-up through %s of the other', async (write) => {
        const channelId = await openA(200_000n);
        let topUp = {};
        const reserve = (): object => {
          const { reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount } = store.getChannel(channelId)!;
          return { reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount };
        };
        const before = sent.length;
        const step = {
          'a token count': async () => buyers[0]!.recordAndPersistTokens(SELLER_A, 5, 6),
          'an AuthAck': () => buyers[0]!.handleAuthAck(SELLER_A, { channelId }),
          'a chain read': () => buyers[0]!.reconcileReserveAmount(SELLER_A, 200_000n),
          'a replay': () => expect(buyers[0]!.resendPendingReserveAuth(SELLER_A, mux)).rejects.toMatchObject({ code: 'buyer-session-state' }),
          'a replay of the opening': () => expect(buyers[0]!.resendReserveAuth(SELLER_A, mux)).rejects.toMatchObject({ code: 'buyer-session-state' }),
        }[write]!;
        await raced(async () => {
          await buyers[1]!.handleAuthAck(SELLER_A, { channelId });
          await buyers[1]!.topUpReserve(SELLER_A, mux);
          topUp = reserve();
        }, step);
        expect(topUp).toMatchObject({ reserveMaxAmount: '400000', reserveAuthPending: true, confirmedReserveAmount: '200000' });
        expect(reserve()).toEqual(topUp);
        expect(sent.slice(before).map((auth) => auth.reserveMaxAmount)).toEqual(['400000']);
      });

      it('keep worker credit, requests and totals signed at the same amount', async () => {
        const channelId = await openA(10_000n);
        for (const buyer of buyers) await buyer.handleAuthAck(SELLER_A, { channelId });
        await ask(buyers[0]!, channelId, 10_000n, 10_000n);
        const before = signed(channelId);
        let after = {};
        await raced(async () => { after = await signWorkerAnswer(channelId); }, () => buyers[0]!.reconcileReserveAmount(SELLER_A, 10_000n));
        expect(after).not.toEqual(before);
        expect(after).toMatchObject({ authMax: '10000', requestCount: 1 });
        expect(signed(channelId)).toEqual(after);
        // Signing the same amount again carries what the other signed.
        await buyers[0]!.resendCurrentSpendingAuth(SELLER_A, mux);
        expect(signed(channelId)).toMatchObject({ requestCount: 1, workerCreditDue: (after as { workerCreditDue: unknown }).workerCreditDue, totals: (after as { totals: unknown }).totals });
      });

      it.each(['an AuthAck', 'a chain read'])('carry nothing of a channel into the one that replaced it during %s', async (write) => {
        const channelId = await openA(200_000n);
        const step = write === 'an AuthAck'
          ? () => buyers[0]!.handleAuthAck(SELLER_A, { channelId })
          : () => buyers[0]!.reconcileReserveAmount(SELLER_A, 200_000n);
        await expect(raced(async () => {
          buyers[1]!.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED);
          await buyers[1]!.authorizeSpending(SELLER_A, mux, 10_000n, 50_000n);
        }, step)).rejects.toMatchObject({ code: 'buyer-session-state' });
        expect(buyers[0]!.isLockConfirmed(SELLER_A)).toBe(false);

        // Until the seller acknowledges the new one, nothing can be spent on it.
        const replacement = buyers[0]!.getActiveSession(SELLER_A)!.sessionId;
        expect(replacement).not.toBe(channelId);
        expect([buyers[0]!.getReserveCeiling(SELLER_A), buyers[0]!.getCumulativeAmount(SELLER_A)]).toEqual([0n, 0n]);
        const before = sent.length;
        await buyers[0]!.handleAuthAck(SELLER_A, { channelId: replacement });
        await ask(buyers[0]!, replacement, 150_000n, 50_000n);
        expect(sent.slice(before).filter((auth) => !auth.reserveMaxAmount).map((auth) => [auth.channelId, auth.cumulativeAmount])).toEqual([[replacement, '50000']]);
      });

      it('count no response of the other away', async () => {
        const channelId = await openA(200_000n);
        await raced(() => { for (let i = 0; i < 3; i++) buyers[1]!.recordAndPersistTokens(SELLER_A, 10, 20); }, () => buyers[0]!.recordAndPersistTokens(SELLER_A, 5, 6));
        expect(store.getChannel(channelId)).toMatchObject({ tokensDelivered: '30', previousConsumption: '60', requestCount: 3 });
      });

      it('forget a channel that the other retired', async () => {
        const channelId = await openA(200_000n);
        await buyers[0]!.handleAuthAck(SELLER_A, { channelId });
        await ask(buyers[0]!, channelId, 100_000n, 200_000n);
        buyers[1]!.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED);
        expect(buyers[0]!.isLockConfirmed(SELLER_A)).toBe(false);
        expect(buyers[0]!.getCumulativeAmount(SELLER_A)).toBe(0n);
      });

      it('send no lower payment than the other sent meanwhile, and go on from that one', async () => {
        const channelId = await openA(200_000n);
        for (const buyer of buyers) await buyer.handleAuthAck(SELLER_A, { channelId });
        sent = [];
        beforeNextWrite(store, () => ask(buyers[1]!, channelId, 100_000n, 200_000n));
        await ask(buyers[0]!, channelId, 50_000n, 200_000n);
        expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['100000']);
        expect(buyers[0]!.getCumulativeAmount(SELLER_A)).toBe(100_000n);
        await ask(buyers[0]!, channelId, 120_000n, 200_000n);
        expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['100000', '120000']);
      });

      describe('right after the other wrote it', () => {
        /** Runs `meanwhile` in the other process once, when the first has written and still waits for the write to be durable. */
        const afterNextWrite = (meanwhile: () => Promise<unknown>): void => {
          const commit = store.commitAuthorization.bind(store);
          let done = false;
          const once = async (): Promise<void> => { if (!done) { done = true; await meanwhile(); } };
          vi.spyOn(store, 'commitAuthorization').mockImplementation((async (...args: Parameters<typeof commit>) => { commit(...args); await once(); }) as never);
          Object.assign(store, { flush: once });
        };
        const openBoth = async (reserve: bigint): Promise<string> => {
          const channelId = await openA(reserve);
          for (const buyer of buyers) await buyer.handleAuthAck(SELLER_A, { channelId });
          sent = [];
          return channelId;
        };

        it('send no payment that is lower by then', async () => {
          const channelId = await openBoth(200_000n);
          afterNextWrite(() => ask(buyers[1]!, channelId, 100_000n, 200_000n));
          await ask(buyers[0]!, channelId, 50_000n, 200_000n);
          expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['100000']);
          expect([buyers[0]!.getCumulativeAmount(SELLER_A), buyers[0]!.getVerifiedCost(SELLER_A)]).toEqual([100_000n, 100_000n]);
        });

        it('keep worker credit signed at the same amount', async () => {
          const channelId = await openBoth(10_000n);
          let after = {};
          afterNextWrite(async () => { after = await signWorkerAnswer(channelId); });
          await ask(buyers[0]!, channelId, 10_000n, 10_000n);
          await buyers[0]!.resendCurrentSpendingAuth(SELLER_A, mux);
          const { workerCreditDue, totals } = after as { workerCreditDue: unknown; totals: unknown };
          expect(signed(channelId)).toMatchObject({ authMax: '10000', requestCount: 1, workerCreditDue, totals });
        });

        it('pay a request once that the other signed on top of', async () => {
          const channelId = await openBoth(200_000n);
          const pay = (requestId: string, costUsdc: bigint): Promise<unknown> => {
            buyers[0]!.recordDeliveredResponse(SELLER_A, requestId, { costUsdc, service: 'chat-model', usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 20 } } as never);
            return buyers[0]!.signPerRequestAuth(SELLER_A, { requestId, service: 'chat-model', inputBytes: new Uint8Array(), outputBytes: new Uint8Array() } as never);
          };
          afterNextWrite(() => ask(buyers[1]!, channelId, 60_000n, 200_000n));
          await expect(pay('first', 50_000n)).rejects.toMatchObject({ code: 'buyer-session-state' });
          await pay('second', 20_000n);
          expect(store.getChannel(channelId)?.authMax).toBe('80000');
        });

        it.each(['a chain read', 'an AuthAck', 'a replay of the opening'])('go on from a top-up that lands during %s', async (write) => {
          const channelId = await openA(200_000n);
          if (write === 'a replay of the opening') await buyers[0]!.handleAuthAck(SELLER_A, { channelId });
          sent = [];
          afterNextWrite(async () => {
            await buyers[1]!.handleAuthAck(SELLER_A, { channelId });
            await buyers[1]!.topUpReserve(SELLER_A, mux);
            await buyers[1]!.reconcileReserveAmount(SELLER_A, 400_000n);
          });
          if (write === 'a chain read') await buyers[0]!.reconcileReserveAmount(SELLER_A, 0n);
          else if (write === 'an AuthAck') await buyers[0]!.handleAuthAck(SELLER_A, { channelId });
          else await expect(buyers[0]!.resendReserveAuth(SELLER_A, mux)).rejects.toMatchObject({ code: 'buyer-session-state' });
          expect(sent.map((auth) => auth.reserveMaxAmount)).toEqual(['400000']);
          expect([buyers[0]!.isLockConfirmed(SELLER_A), buyers[0]!.getReserveCeiling(SELLER_A), buyers[0]!.hasPendingReserveAuth(SELLER_A)]).toEqual([true, 400_000n, false]);
        });

        it('stay unconfirmed when the opening is replayed during an AuthAck', async () => {
          const channelId = await openA(200_000n);
          afterNextWrite(async () => {
            await buyers[1]!.handleAuthAck(SELLER_A, { channelId });
            await buyers[1]!.resendReserveAuth(SELLER_A, mux);
          });
          await buyers[0]!.handleAuthAck(SELLER_A, { channelId });
          expect([buyers[0]!.isLockConfirmed(SELLER_A), buyers[0]!.hasPendingReserveAuth(SELLER_A)]).toEqual([false, true]);
        });
      });

      it('sign no more than the opening after the other replayed it over a pending top-up', async () => {
        const channelId = await openA(200_000n);
        await buyers[0]!.handleAuthAck(SELLER_A, { channelId });
        await buyers[0]!.topUpReserve(SELLER_A, mux);
        await buyers[1]!.resendReserveAuth(SELLER_A, mux);
        await buyers[1]!.handleAuthAck(SELLER_A, { channelId });
        sent = [];
        await ask(buyers[0]!, channelId, 300_000n, 200_000n);
        expect(sent.filter((auth) => !auth.reserveMaxAmount).map((auth) => auth.cumulativeAmount)).toEqual(['200000']);
        expect(store.getChannel(channelId)?.highestReserveAmount).toBe('400000');
      });

      it('keep a confirmation when a replay is refused', async () => {
        const channelId = await openA(200_000n);
        await buyers[0]!.handleAuthAck(SELLER_A, { channelId });
        sent = [];
        vi.spyOn(buyers[0]!, 'getBalance').mockRejectedValueOnce(new Error('offline'));
        await expect(buyers[0]!.resendReserveAuth(SELLER_A, mux)).rejects.toMatchObject({ code: 'chain-rpc-unavailable' });
        expect([sent.length, buyers[0]!.isLockConfirmed(SELLER_A)]).toEqual([0, true]);
      });

      it('take over what the other stored after the same write failed', async () => {
        const channelId = await openA(200_000n);
        const { _db } = store as unknown as { _db: { exec(sql: string): void } };
        const failing = async (step: Promise<unknown>): Promise<void> => {
          await expect(step).rejects.toThrow('disk full');
          _db.exec('DROP TRIGGER fail');
        };
        const failWrites = (): void => _db.exec("CREATE TRIGGER fail BEFORE INSERT ON payment_channels BEGIN SELECT RAISE(ABORT, 'disk full'); END");
        failWrites();
        await failing(buyers[0]!.handleAuthAck(SELLER_A, { channelId }));
        await buyers[1]!.handleAuthAck(SELLER_A, { channelId });
        expect(buyers[0]!.isLockConfirmed(SELLER_A)).toBe(true);

        failWrites();
        await failing(ask(buyers[0]!, channelId, 50_000n, 200_000n));
        await ask(buyers[1]!, channelId, 50_000n, 200_000n);
        buyers[0]!.getActiveSession(SELLER_A);
        expect(buyers[0]!.getCumulativeAmount(SELLER_A)).toBe(50_000n);
      });

      it('keep both the confirmation and the job of a video', async () => {
        const price = 250_000n;
        buyers[0]!.trackRequestBilling('video', videoCreate(price));
        const channelId = await buyers[0]!.openOneOffChannel(SELLER_B, 'video', computeOneOffChannelPlan(price, 1_000_000n, 6_500n), mux);
        const opened = store.getChannel(channelId)!;
        for (const first of ['confirmation', 'job']) {
          store.upsertChannel({ ...opened, oneOffVideoJob: null });
          buyers = [newBuyer(store), newBuyer(otherStore)];
          const [writer, other] = buyers as [BuyerPaymentManager, BuyerPaymentManager];
          const confirm = (buyer: BuyerPaymentManager): Promise<void> => buyer.handleAuthAck(SELLER_B, { channelId });
          const saveJob = (buyer: BuyerPaymentManager): void => { buyer.trackVideoJob(SELLER_B, 'venice-video', 'job', videoCreate(price), 'video'); };
          if (first === 'job') saveJob(other);
          else await confirm(other);
          vi.spyOn(store, 'getChannel').mockReturnValueOnce(opened);
          if (first === 'job') await confirm(writer);
          else saveJob(writer);
          expect(otherStore.getChannel(channelId), `${first} first`).toMatchObject({ reserveAuthPending: false, confirmedReserveAmount: '250000', oneOffVideoJob: expect.any(String) });
        }
      });
    });

    it('needs a store that checks and stores an authorization in one step', () => {
      Object.assign(store, { commitAuthorization: undefined });
      expect(() => newBuyer(store)).toThrow('commitAuthorization');
    });

    it('sends nothing that the store did not check', async () => {
      start({ maxReserveAmountUsdc: 200_000n });
      const commit = store.commitAuthorization.bind(store);
      const unchecked = (): void => { vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((row, services) => commit(row, services)); };
      unchecked();
      await expect(buyers[0]!.authorizeSpending(SELLER_A, mux, 10_000n, 200_000n)).rejects.toMatchObject({ code: 'buyer-reserve-misconfigured' });
      expect(sent).toEqual([]);

      const channelId = await buyers[0]!.authorizeSpending(SELLER_B, mux, 10_000n, 200_000n);
      await buyers[0]!.handleAuthAck(SELLER_B, { channelId });
      sent = [];
      unchecked();
      manager = buyers[0]!;
      await prompt(SELLER_B, channelId, 50_000n, 200_000n);
      expect(sent).toEqual([]);
    });

    it('sends no replay of an opening that the other retired while it was signed', async () => {
      const start = Date.now();
      vi.useFakeTimers({ toFake: ['Date'], now: start });
      const first = buyers[0]!;
      const channelId = await first.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
      const replaying = newBuyer(otherStore);
      vi.setSystemTime(start + 5_000_000);
      chain.set(channelId, NO_CHANNEL);
      beforeNextWrite(otherStore, () => { first.retireSession(SELLER_A, CHANNEL_STATUS.GHOST); });
      await expectRefused(() => replaying.resendPendingReserveAuth(SELLER_A, mux), 'buyer-session-state');
      expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.GHOST);
      // Nothing of it can land, so the whole cap is left to both.
      expect([await first.reserveBudgetLeft(), await replaying.reserveBudgetLeft()]).toEqual([CAP, CAP]);
    });
  });

  it('counts a retired channel again when its deadline or its confirmation changed after it was read as missing', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const channelId = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    vi.setSystemTime(start + 5_000_000);
    chain.set(channelId, NO_CHANNEL);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    const retired = store.getChannel(channelId)!;
    expect(await manager.reserveBudgetLeft()).toBe(CAP);

    store.upsertChannel({ ...retired, latestReserveDeadline: Math.floor(Date.now() / 1000) + 900 });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
    store.upsertChannel({ ...retired, reserveAuthPending: false, confirmedReserveAmount: STEP.toString() });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
    store.upsertChannel(retired);
    expect(await manager.reserveBudgetLeft()).toBe(CAP);
  });

  it('records a reserve the chain shows above the cap, and signs nothing more', async () => {
    const channelId = await open(SELLER_A, STEP);
    await manager.reconcileReserveAmount(SELLER_A, CAP + STEP);
    expect(store.getChannel(channelId)).toMatchObject({ confirmedReserveAmount: (CAP + STEP).toString(), highestReserveAmount: (CAP + STEP).toString() });
    expect(await manager.reserveBudgetLeft()).toBe(0n);
    await expectRefused(() => open(SELLER_B, 1n));
  });

  /** What a buyer tracks of a request that creates one video at `price`. */
  const videoCreate = (price: bigint) => ({
    context: { sellerPeerId: SELLER_B, service: 'video-model', provider: 'venice', serviceApiProtocol: 'venice-video', unitLimits: { video_generations: 1 } },
    requestFacts: { kind: 'video', video: { protocol: 'venice-video', action: 'create' } },
    unitModel: { version: 1, components: [{ unit: 'video_generations', priceUsd: Number(price) / 1_000_000 }] },
    estimatedCostUsdc: price,
  }) as never;

  it('refuses a one-off plan that opens with more than its price, before anything is signed', async () => {
    const sign = vi.spyOn(wallet, 'signTypedData');
    manager.trackRequestBilling('video', videoCreate(250_000n));
    await expectRefused(() => manager.openOneOffChannel(SELLER_B, 'video', {
      openingReserveAmount: '600000', requiredCumulativeAmount: '0', requestCost: '250000',
    }, mux), 'buyer-session-state');
    expect(sign).not.toHaveBeenCalled();
    expect(await manager.reserveBudgetLeft()).toBe(CAP);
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

  it('keeps a reserve that never opened counted while this machine\'s clock runs ahead of the chain\'s', async () => {
    const start = Math.floor(Date.now() / 1000);
    const never = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    const deadline = store.getChannel(never)!.latestReserveDeadline!;
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(never, NO_CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60_000 });
    for (const time of [() => start, () => deadline, () => { throw new Error('RPC unavailable'); }]) {
      blockTime = time;
      await expectRefused(() => open(SELLER_B));
      startBuyer();
      await expectRefused(() => open(SELLER_B));
    }
    blockTime = () => deadline + 60 * 60 + 1;
    await open(SELLER_B);
    expect(sent.at(-1)?.reserveMaxAmount).toBe('300000');
  });

  it('counts a closed channel with its whole reserve until the close is final', async () => {
    const channelId = await open(SELLER_A);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 10_000n);
    chain.set(channelId, { status: CLOSED, settled: 10_000n });
    finalized.set(channelId, { status: OPEN });
    await expectRefused(() => open(SELLER_B));
    // The close was reorganized away.
    chain.set(channelId, { status: OPEN });
    await expectRefused(() => open(SELLER_B));

    chain.set(channelId, { status: CLOSED, settled: 10_000n });
    finalized.clear();
    blockTime = () => { throw new Error('finalized block unavailable'); };
    await expectRefused(() => open(SELLER_B));
    blockTime = () => Math.floor(Date.now() / 1000);
    expect(await manager.reserveBudgetLeft()).toBe(CAP - 10_000n);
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
    const create = (requestId: string): Promise<string> => {
      manager.trackRequestBilling(requestId, videoCreate(250_000n));
      return manager.openOneOffChannel(SELLER_B, requestId, computeOneOffChannelPlan(250_000n, 1_000_000n, 6_500n), mux);
    };
    // An opening that fails on its balance read leaves nothing counted.
    deposits = async () => { throw new Error('RPC unavailable'); };
    await expectRefused(() => create('video-0'), 'chain-rpc-unavailable');
    deposits = async () => ({ available: 100_000_000n, reserved: 0n });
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
    const channels = chainReader(async (channelId) => ({ ...NO_CHANNEL, ...chain.get(channelId) }) as ChannelInfo);
    const depositsClient = { getBuyerBalance: () => deposits() } as unknown as DepositsClient;
    vi.spyOn(manager, 'isLockConfirmed').mockReturnValue(true);
    return new BuyerPaymentNegotiator(identity as never, manager, depositsClient, channels as unknown as ChannelsClient, store, {}, { emit: () => true });
  }
  const peer = { peerId: SELLER_B, lastSeen: 0, providers: ['openai'] } as never;

  it('refuses a payment signed elsewhere, which only a buyer without the cap takes', async () => {
    const channelId = `0x${'44'.repeat(32)}`;
    const header = btoa(JSON.stringify({
      channelId, cumulativeAmount: '1', metadataHash: `0x${'00'.repeat(32)}`, metadata: '0x', spendingAuthSig: `0x${'33'.repeat(65)}`,
    }));
    await expectRefused(() => startNegotiator().applyExternalSpendingAuth(peer, conn, header), 'invalid-spending-auth-header');
    expect(store.getChannel(channelId)).toBeNull();

    startBuyer({ maxTotalBudgetUsdc: undefined });
    await startNegotiator().applyExternalSpendingAuth(peer, conn, header);
    expect(store.getChannel(channelId)).toMatchObject({ authMax: '1' });
    // Set later, the cap counts it with a whole reserve step: nothing stored says what it reserved.
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  const negotiate = (): Promise<{ action: string }> => startNegotiator().handle402(
    {
      requestId: 'r', statusCode: 402, headers: {},
      body: new TextEncoder().encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' })),
    } as never,
    peer,
    conn,
    { requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array() },
  );

  it('opens a new channel with what the cap has left', async () => {
    await open(SELLER_A);
    expect((await negotiate()).action).toBe('retry');
    expect(manager.getActiveSession(SELLER_B)?.reserveMaxAmount).toBe('200000');
  });

  it('opens it also when the deposits hold no more than that', async () => {
    await open(SELLER_A);
    deposits = async () => ({ available: 200_000n, reserved: 300_000n });
    expect((await negotiate()).action).toBe('retry');
    expect(manager.getActiveSession(SELLER_B)?.reserveMaxAmount).toBe('200000');
  });

  describe('gives the budget back when what was signed is never sent', () => {
    const failStore = (): void => {
      for (const write of ['commitAuthorization', 'upsertChannel'] as const) vi.spyOn(store, write).mockImplementationOnce(() => { throw new Error('disk full'); });
    };

    it('for a new channel that cannot be stored', async () => {
      failStore();
      await expect(open(SELLER_A)).rejects.toThrow('disk full');
      expect(await manager.reserveBudgetLeft()).toBe(CAP);
    });

    it('for a top-up that cannot be stored', async () => {
      startBuyer({ maxTotalBudgetUsdc: 3n * STEP });
      await open(SELLER_A);
      failStore();
      await expect(manager.topUpReserve(SELLER_A, mux)).rejects.toThrow('disk full');
      expect(await manager.reserveBudgetLeft()).toBe(2n * STEP);
    });

    // The top-up reads the balance once to size itself and once for the budget.
    it.each([1, 2])('for a top-up whose channel is retired during balance read %i', async (retireAt) => {
      startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
      const channelId = await open(SELLER_A);
      chain.set(channelId, { status: OPEN });
      let reads = 0;
      deposits = async () => {
        if (++reads === retireAt) manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
        return { available: 100_000_000n, reserved: 0n };
      };
      const before = sent.length;
      await manager.topUpReserve(SELLER_A, mux);
      expect(sent).toHaveLength(before);
      expect(await manager.reserveBudgetLeft()).toBe(STEP);
    });

    it('for a spend whose channel is retired while it is signed', async () => {
      startBuyer({ maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: 400_000n });
      const [a, b] = [await open(SELLER_A, 400_000n), await open(SELLER_B, 400_000n)];
      startBuyer();
      chain.set(a, { status: OPEN });
      const sign = wallet.signTypedData.bind(wallet);
      vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
        manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
        return sign(...args);
      });
      const before = sent.length;
      await prompt(SELLER_A, a, 350_000n).catch(() => {});
      expect(sent).toHaveLength(before);
      await prompt(SELLER_B, b, 400_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(400_000n);
    });

    it('and remembers what a closed channel cost', async () => {
      const a = await open(SELLER_A);
      await prompt(SELLER_A, a, 300_000n);
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED);
      chain.set(a, { status: CLOSED, settled: 50_000n });
      const b = await open(SELLER_B, 350_000n);
      // With no read that could find it again:
      chain.delete(a);
      await prompt(SELLER_B, b, 350_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(350_000n);
    });
  });

  it('gives back a top-up and a replay of the opening that overlap, when their channel is retired', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    const a = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    chain.set(a, { status: OPEN });
    // So close to its deadline that the replay is signed anew.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 880_000 });
    const signing = [gate(), gate()];
    const release = [gate(), gate()];
    const sign = wallet.signTypedData.bind(wallet);
    let signed = 0;
    vi.spyOn(wallet, 'signTypedData').mockImplementation(async (...args) => {
      const turn = signed++;
      signing[turn]?.open();
      await release[turn]?.opened;
      return sign(...args);
    });
    const before = sent.length;
    const topUp = manager.topUpReserve(SELLER_A, mux);
    await signing[0]!.opened;
    const replay = manager.resendPendingReserveAuth(SELLER_A, mux);
    await signing[1]!.opened;
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    release[0]!.open();
    await topUp;
    release[1]!.open();
    await expect(replay).rejects.toMatchObject({ code: 'buyer-session-state' });
    vi.mocked(wallet.signTypedData).mockRestore();
    expect(sent).toHaveLength(before);
    expect(await manager.reserveBudgetLeft()).toBe(STEP);
  });

  it.each([
    { left: 'nothing', reserved: 500_000n },
    { left: 'less than one request', reserved: 495_000n },
  ])('says the budget is used up, not the deposits, when it has $left', async ({ reserved }) => {
    startBuyer({ maxReserveAmountUsdc: 1_000_000n });
    await open(SELLER_A, reserved);
    deposits = async () => ({ available: 500_000n, reserved });
    await expectRefused(() => negotiate());
  });

  it('says so also when the deposits are used up with it', async () => {
    startBuyer({ maxReserveAmountUsdc: 1_000_000n });
    await open(SELLER_A, CAP);
    deposits = async () => ({ available: 0n, reserved: CAP });
    await expectRefused(() => negotiate());
  });

  it('lets a second 402 of the same new seller join the opening that takes what the cap has left', async () => {
    const earlier = await open(SELLER_A);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(earlier, { status: OPEN });
    const negotiator = startNegotiator();
    // The negotiator installs its own reader: 20 ms per read, like an RPC.
    manager.setChannelReader(chainReader(async (channelId) => {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return { buyer: wallet.address, seller: peer, deposit: STEP, settled: 0n, ...chain.get(channelId) } as unknown as ChannelInfo;
    }));
    const paymentRequired = () => negotiator.handle402(
      {
        requestId: 'r', statusCode: 402, headers: {},
        body: new TextEncoder().encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' })),
      } as never,
      peer,
      conn,
      { requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array() },
    );
    const first = paymentRequired();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    const second = paymentRequired();
    await expect(Promise.all([first, second])).resolves.toMatchObject([{ action: 'retry' }, { action: 'retry' }]);
  });

  it('keeps counting a top-up the seller holds after the opening is replayed and the buyer restarts', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await open(SELLER_A);
    // The seller acknowledged but never called reserve(): the chain holds no deposit.
    manager.setChannelDepositReader(async () => 0n);
    await manager.topUpReserve(SELLER_A, mux);
    await manager.resendReserveAuth(SELLER_A, mux);
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await expectRefused(() => open(SELLER_B));
  });

  it('keeps counting a top-up when an older copy of the channel is stored over it', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    const a = await open(SELLER_A);
    const sign = wallet.signTypedData.bind(wallet);
    // The top-up is stored while a spend of the same channel is being signed.
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      await manager.topUpReserve(SELLER_A, mux);
      return sign(...args);
    });
    await prompt(SELLER_A, a, 100_000n);
    expect(sent.map((auth) => auth.reserveMaxAmount ?? null)).toEqual(['300000', '600000', null]);
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await expectRefused(() => open(SELLER_B));
  });

  it('keeps counting an unexpired replayed reserve when an older copy of the channel is stored over it', async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    const a = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    const firstDeadline = store.getChannel(a)!.deadline;

    // The pending opening is re-signed with a fresh deadline while a spend of the same channel is being signed.
    vi.setSystemTime(t0 + 4_000_000);
    const sign = wallet.signTypedData.bind(wallet);
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      await manager.resendPendingReserveAuth(SELLER_A, mux);
      return sign(...args);
    });
    await prompt(SELLER_A, a, STEP);
    const replayedDeadline = sent.filter((auth) => auth.channelId === a && auth.reserveDeadline).at(-1)!.reserveDeadline!;

    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(a, NO_CHANNEL);
    const checkSec = firstDeadline + 3601;
    expect(checkSec).toBeLessThan(replayedDeadline);
    vi.setSystemTime(checkSec * 1000);
    startBuyer();
    await expectRefused(() => open(SELLER_B, CAP));
  });

  it('keeps counting an unexpired top-up when an older copy of the channel is stored over it', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    const a = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    const firstDeadline = store.getChannel(a)!.deadline;
    vi.setSystemTime(t0 + 4_000_000);
    const sign = wallet.signTypedData.bind(wallet);
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      await manager.topUpReserve(SELLER_A, mux);
      return sign(...args);
    });
    await prompt(SELLER_A, a, 100_000n);

    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(a, NO_CHANNEL);
    vi.setSystemTime((firstDeadline + 3601) * 1000);
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await expectRefused(() => open(SELLER_B));
  });

  describe('after a restart, pays in full once the chain shows an earlier channel cost less than was signed', () => {
    let current: string;
    /** Seller A's channel is signed to 300,000, closed at 50,000; seller B's holds 450,000. Then the buyer restarts. */
    beforeEach(async () => {
      const a = await open(SELLER_A);
      await prompt(SELLER_A, a, 300_000n);
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 50_000n);
      chain.set(a, { status: CLOSED, settled: 50_000n });
      startBuyer({ maxReserveAmountUsdc: 450_000n });
      current = await open(SELLER_B, 450_000n);
      startBuyer({ maxReserveAmountUsdc: 450_000n });
    });

    it('for a delivered response', async () => {
      manager.recordDeliveredResponse(SELLER_B, 'served', { costUsdc: 400_000n });
      const { payload } = await manager.signPerRequestAuth(SELLER_B, { inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), requestId: 'served' });
      expect(payload.cumulativeAmount).toBe('400000');
    });

    it('for a seller\'s prompt', async () => {
      await prompt(SELLER_B, current, 400_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(400_000n);
    });

    it('for a 402 catch-up', async () => {
      await manager.extendCurrentSpendingAuth(SELLER_B, 10_000n, mux, 400_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(400_000n);
    });
  });

  describe('with one-off videos opened by a reserve batch', () => {
    const PRICE = 2_000_000n;
    const FEE = 650_000n;
    const plan = computeOneOffChannelPlan(PRICE, 1_000_000n, 6_500n);
    const video = {
      context: { sellerPeerId: SELLER_B, service: 'video-model', provider: 'venice', serviceApiProtocol: 'venice-video', unitLimits: { video_generations: 1 } },
      requestFacts: { kind: 'video', video: { protocol: 'venice-video', action: 'create', duration: 5 } },
      unitModel: { version: 1, components: [{ unit: 'video_generations', priceUsd: 2 }] },
      estimatedCostUsdc: PRICE,
    } as never;
    const startVideoBuyer = (): void => startBuyer({ maxTotalBudgetUsdc: PRICE, maxReserveAmountUsdc: 1_000_000n });
    beforeEach(startVideoBuyer);

    async function create(requestId: string): Promise<string> {
      manager.trackRequestBilling(requestId, video);
      const channelId = await manager.openOneOffChannel(SELLER_B, requestId, plan, mux);
      await manager.handleAuthAck(SELLER_B, { channelId });
      manager.trackVideoJob(SELLER_B, 'venice-video', `job-${requestId}`, video, requestId);
      return channelId;
    }

    function deliver(requestId: string): void {
      expect(manager.trackVideoRetrieve(SELLER_B, 'venice-video', `job-${requestId}`, `get-${requestId}`)).toBe(true);
      expect(manager.recordVideoDelivered(SELLER_B, 'venice-video', `job-${requestId}`, `get-${requestId}`)).toBe('recorded');
    }

    const askForPrice = (requestId: string, channelId: string): Promise<void> => manager.handleNeedAuth(SELLER_B, {
      channelId, requiredCumulativeAmount: PRICE.toString(), currentAcceptedCumulative: FEE.toString(), deposit: PRICE.toString(),
      lastRequestCost: PRICE.toString(), requestId: `get-${requestId}`, billingUsage: { version: 1, units: { video_generations: '1' } } as never,
    }, mux);

    /** The seller delivers the video and asks for its price: what the buyer signs. */
    async function paidFor(requestId: string, channelId: string): Promise<string | undefined> {
      deliver(requestId);
      const before = sent.length;
      await askForPrice(requestId, channelId);
      return sent.slice(before).at(-1)?.cumulativeAmount;
    }

    it('pays for a delivered video after an earlier open failed at its balance read', async () => {
      deposits = async () => { throw new Error('RPC unavailable'); };
      const sign = vi.spyOn(wallet, 'signTypedData');
      await expectRefused(() => create('failed'), 'chain-rpc-unavailable');
      expect(sign).not.toHaveBeenCalled();
      sign.mockRestore();
      deposits = async () => ({ available: 100_000_000n, reserved: 0n });
      expect(await paidFor('retry', await create('retry'))).toBe(PRICE.toString());
    });

    it('pays for a delivered video after an earlier one could not be stored', async () => {
      vi.spyOn(store, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); });
      await expect(create('failed')).rejects.toThrow('disk full');
      expect(await paidFor('retry', await create('retry'))).toBe(PRICE.toString());
    });

    it('pays for a delivered video after a restart, when the refused one before it cost nothing', async () => {
      const refused = await create('refused');
      manager.retireOneOffChannel(refused);
      chain.set(refused, { status: CLOSED });
      const channelId = await create('second');
      startVideoBuyer();
      expect(await paidFor('second', channelId)).toBe(PRICE.toString());
    });

    it('signs no spend past the cap when the seller asks for the price twice at once', async () => {
      startBuyer({ maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: PRICE, maxPerRequestUsdc: PRICE });
      await open(SELLER_A, PRICE);
      const channelId = await create('twice');
      startBuyer({ maxTotalBudgetUsdc: PRICE, maxReserveAmountUsdc: PRICE, maxPerRequestUsdc: PRICE });

      const signing = [gate(), gate()];
      const release = [gate(), gate()];
      const sign = wallet.signTypedData.bind(wallet);
      let signed = 0;
      vi.spyOn(wallet, 'signTypedData').mockImplementation(async (...args) => {
        const turn = signed++;
        signing[turn]?.open();
        await release[turn]?.opened;
        if (turn === 0) throw new Error('signer failed');
        return sign(...args);
      });
      deliver('twice');
      // Both frames are under way; the first one's signature fails.
      const frames = Promise.allSettled([askForPrice('twice', channelId), askForPrice('twice', channelId)]);
      await signing[0]!.opened;
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      release[0]!.open();
      await signing[1]!.opened;

      // Meanwhile the other seller is paid for what it delivered.
      manager.recordDeliveredResponse(SELLER_A, 'chat', { costUsdc: PRICE - FEE });
      await manager.signPerRequestAuth(SELLER_A, { inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), requestId: 'chat' }).catch(() => {});
      release[1]!.open();
      await frames;
      vi.mocked(wallet.signTypedData).mockRestore();

      const spent = store.getBuyerPaymentChannels(wallet.address).reduce((sum, row) => sum + BigInt(row.authMax), 0n);
      expect(spent).toBeLessThanOrEqual(PRICE);
      expect(store.getChannel(channelId)?.authMax).toBe(PRICE.toString());
    });

    it('signs an opening with a single balance read', async () => {
      let reads = 0;
      deposits = async () => { reads += 1; return { available: 100_000_000n, reserved: 0n }; };
      await create('one');
      expect(reads).toBe(1);
      expect(sent.at(-1)?.reserveBatch).toMatchObject({ maxAmount: PRICE.toString(), cumulativeAmount: FEE.toString() });
    });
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

  /** The most one channel's headers sign, in themselves or in their reserve batches. */
  const signedMost = (auths: SpendingAuthPayload[]): { reserve: bigint; spend: bigint } => {
    const most = (values: Array<string | undefined>): bigint => values.reduce((x, y) => (BigInt(y ?? '0') > x ? BigInt(y!) : x), 0n);
    return {
      reserve: most(auths.flatMap((auth) => [auth.reserveMaxAmount, auth.reserveBatch?.maxAmount])),
      spend: most(auths.flatMap((auth) => [auth.cumulativeAmount, auth.reserveBatch?.cumulativeAmount])),
    };
  };
  /** The contract settles what was spent, and never more than the deposit. */
  const settledOf = (auths: SpendingAuthPayload[]): bigint => {
    const { reserve, spend } = signedMost(auths);
    return spend < reserve ? spend : reserve;
  };

  /** More seeds: BUDGET_FUZZ_SEEDS=600, from BUDGET_FUZZ_FROM. */
  it('never has more signed than the cap, whatever happens in which order', async () => {
    const seeds = Number(process.env.BUDGET_FUZZ_SEEDS ?? 40);
    const from = Number(process.env.BUDGET_FUZZ_FROM ?? 1);
    const sellers = ['a1', 'b2', 'c3'].map((byte) => toPeerId(byte.repeat(20)));
    const config = { maxTotalBudgetUsdc: 1_000_000n, maxReserveAmountUsdc: STEP };
    let signatures = 0;
    let otherStore: ChannelStore | null = null;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    for (let seed = from; seed < from + seeds; seed++) {
      let state = seed * 0x9e3779b1;
      const random = (): number => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
      };
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const amount = (max: bigint): bigint => (BigInt(Math.floor(random() * 20) + 1) * max) / 20n;

      // Another wallet's rows never count, so each seed starts from an empty history.
      store.close();
      otherStore?.close();
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), 'buyer-total-budget-'));
      store = new ChannelStore(dir);
      otherStore = new ChannelStore(dir);
      sent = [];
      chain = new Map();
      beforeRead = async () => { await new Promise<void>((resolve) => { setImmediate(resolve); }); };
      // Often something else happens between what a buyer read of a channel and its write.
      for (const each of [store, otherStore]) {
        const commit = each.commitAuthorization.bind(each);
        each.commitAuthorization = (async (...args: Parameters<typeof commit>) => {
          if (random() < 0.5) await beforeRead('');
          commit(...args);
        }) as never;
      }
      // Half the seeds start with channels from before the cap, which reserve more than it together: only the spends are bounded then.
      const old = seed % 2 === 0 ? 500_000n : 0n;
      if (old) {
        startBuyer({ ...config, maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: old });
        for (const seller of sellers) await open(seller, old);
      }
      const most = { reserve: old ? 3n * old : config.maxTotalBudgetUsdc, spend: config.maxTotalBudgetUsdc };
      // Two buyers of the wallet, as in two processes: either may take any step.
      const buyers = [newBuyer(store, config), newBuyer(otherStore, config)];

      /** What the sellers hold in signatures, in total: the highest per channel, or what a closed one settled. One that never landed holds only what can still land. */
      const held = (limit: 'reserve' | 'spend'): bigint => {
        const now = Math.floor(Date.now() / 1000);
        const landable = new Set(sent.filter((auth) => Math.max(auth.reserveDeadline ?? 0, auth.reserveBatch?.deadline ?? 0) >= now).map((auth) => auth.channelId));
        return [...new Set(sent.map((auth) => auth.channelId))].reduce((sum, id) => {
          if (chain.get(id)?.status === CLOSED) return sum + chain.get(id)!.settled!;
          if (chain.get(id) === NO_CHANNEL && !landable.has(id)) return sum;
          return sum + signedMost(sent.filter((auth) => auth.channelId === id))[limit];
        }, 0n);
      };
      const opening = new Set<string>();
      const step = async (): Promise<unknown> => {
        manager = pick(buyers);
        const seller = pick(sellers);
        const channelId = manager.getActiveSession(seller)?.sessionId;
        if (!channelId) {
          // One opening per seller at a time, as under the negotiator's lock.
          if (opening.has(seller)) return;
          opening.add(seller);
          return open(seller, amount(STEP)).finally(() => opening.delete(seller));
        }
        switch (pick(['topUp', 'topUp', 'replayOpening', 'replayPending', 'prompt', 'prompt', 'land', 'retire', 'close'] as const)) {
          case 'topUp': return manager.topUpReserve(seller, mux);
          case 'replayOpening': return manager.resendReserveAuth(seller, mux);
          case 'replayPending': return manager.resendPendingReserveAuth(seller, mux);
          case 'prompt': return prompt(seller, channelId, amount(old || STEP), old || STEP);
          case 'land': return manager.reconcileReserveAmount(seller, BigInt(manager.getActiveSession(seller)?.reserveMaxAmount ?? '0'));
          case 'retire':
            if (chain.get(channelId)?.status !== CLOSED) chain.set(channelId, random() < 0.5 ? { status: OPEN } : NO_CHANNEL);
            return manager.retireSession(seller, CHANNEL_STATUS.GHOST);
          case 'close': {
            const settled = settledOf(sent.filter((auth) => auth.channelId === channelId));
            manager.retireSession(seller, CHANNEL_STATUS.SETTLED);
            if (chain.get(channelId)?.status !== CLOSED) chain.set(channelId, { status: CLOSED, settled });
          }
        }
      };
      for (let turn = 0; turn < 30; turn++) {
        // Up to three at once, refusals included: only what was sent matters.
        await Promise.allSettled(Array.from({ length: 1 + Math.floor(random() * 3) }, step));
        expect(held('reserve'), `reserves, seed ${seed}, turn ${turn}`).toBeLessThanOrEqual(most.reserve);
        expect(held('spend'), `spends, seed ${seed}, turn ${turn}`).toBeLessThanOrEqual(most.spend);
        if (random() < 0.2) buyers[0] = newBuyer(store, config);
        if (random() < 0.2) buyers[1] = newBuyer(otherStore, config);
        // Often within a signature's lifetime, sometimes past it and the hour the buyer waits.
        vi.setSystemTime(Date.now() + Math.floor(random() * (random() < 0.2 ? 6_000_000 : 600_000)));
      }
      signatures += sent.length;
    }
    otherStore?.close();
    // Not vacuous.
    expect(signatures).toBeGreaterThan(seeds * 10);
  }, 120_000);
});
