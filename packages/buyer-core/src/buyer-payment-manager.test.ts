import { describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { toPeerId } from '@antseed/protocol';
import type { SpendingAuthPayload } from '@antseed/protocol/messages';
import { BuyerPaymentManager } from './buyer-payment-manager.js';
import { CHANNEL_STATUS, type BuyerChannelStore, type StoredChannel } from './channel-store-types.js';
import type { PaymentMux } from './payment-mux.js';

const SELLER = toPeerId('5e'.repeat(20));
const MAX_PER_REQUEST = 1_000_000n;

function memoryChannelStore(): BuyerChannelStore {
  const channels = new Map<string, StoredChannel>();
  return {
    upsertChannel: (channel: StoredChannel) => { channels.set(channel.sessionId, channel); },
    getChannel: (id: string) => channels.get(id) ?? null,
    getActiveChannelByPeerAndBuyer: (peerId: string, role: string, buyer: string) =>
      [...channels.values()].find((c) =>
        c.peerId === peerId && c.role === role && c.buyerEvmAddr === buyer && c.status === CHANNEL_STATUS.ACTIVE) ?? null,
    getActiveChannelsByBuyer: () => [],
    replaceMetadataServiceTotals: () => {},
    getChannelMetadata: () => undefined,
  } as unknown as BuyerChannelStore;
}

function newPaymentManager(wallet = Wallet.createRandom(), store = memoryChannelStore()): BuyerPaymentManager {
  return new BuyerPaymentManager(
    { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet },
    {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: `0x${'dd'.repeat(20)}`,
      channelsContractAddress: `0x${'cc'.repeat(20)}`,
      usdcAddress: `0x${'ee'.repeat(20)}`,
      identityRegistryAddress: `0x${'ff'.repeat(20)}`,
      chainId: 31337,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: MAX_PER_REQUEST,
      maxReserveAmountUsdc: 10_000_000n,
      dataDir: '/nonexistent',
    },
    store,
  );
}

/** The mark of the sent top-up a request to SELLER would go out under, if any. */
const topUpMark = (manager: BuyerPaymentManager): number | undefined => manager.sellerTimingState(SELLER).topUp?.mark;

async function sessionSignedUpTo(cumulative: bigint, manager = newPaymentManager()) {
  const sent: SpendingAuthPayload[] = [];
  const mux = {
    sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); },
    sendReserveAuth: () => {},
  } as unknown as PaymentMux;

  const channelId = await manager.authorizeSpending(SELLER, mux, 10_000n);
  await manager.handleAuthAck(SELLER, { channelId });
  // The buyer pays a cost claim only for a response it recorded.
  manager.recordDeliveredResponse(SELLER, 'paid-request', { costUsdc: cumulative });
  await manager.handleNeedAuth(SELLER, {
    channelId,
    requiredCumulativeAmount: cumulative.toString(),
    currentAcceptedCumulative: '0',
    deposit: '10000000',
    requestId: 'paid-request',
    lastRequestCost: cumulative.toString(),
  }, mux);
  expect(manager.getCumulativeAmount(SELLER)).toBe(cumulative);
  sent.length = 0;
  return { manager, mux, sent };
}

describe('BuyerPaymentManager 402 catch-up', () => {
  it('signs exactly the seller-required cumulative, without adding minBudgetPerRequest on top', async () => {
    const { manager, mux, sent } = await sessionSignedUpTo(1_000n);

    await manager.extendCurrentSpendingAuth(SELLER, 500_000n, mux, 4_000n);

    expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['4000']);
    expect(manager.getCumulativeAmount(SELLER)).toBe(4_000n);
  });

  it('caps the seller-required cumulative at verified spend plus maxPerRequestUsdc', async () => {
    const { manager, mux, sent } = await sessionSignedUpTo(1_000n);

    await manager.extendCurrentSpendingAuth(SELLER, 500_000n, mux, 5_000_000n);

    expect(sent.map((auth) => auth.cumulativeAmount)).toEqual([(1_000n + MAX_PER_REQUEST).toString()]);
  });

  it('advances by minBudgetPerRequest when the seller gives no target', async () => {
    const { manager, mux, sent } = await sessionSignedUpTo(1_000n);

    await manager.extendCurrentSpendingAuth(SELLER, 500_000n, mux);

    expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['501000']);
  });
});

describe('BuyerPaymentManager opening reserve', () => {
  it('reports the opening reserve as pending until the seller acknowledges it', async () => {
    const manager = newPaymentManager();
    const mux = { sendSpendingAuth: () => {}, sendReserveAuth: () => {} } as unknown as PaymentMux;

    expect(manager.isOpeningReservePending(SELLER)).toBe(false);
    const channelId = await manager.authorizeSpending(SELLER, mux, 10_000n);
    expect(manager.isOpeningReservePending(SELLER)).toBe(true);
    await manager.handleAuthAck(SELLER, { channelId });
    expect(manager.isOpeningReservePending(SELLER)).toBe(false);
  });
});

describe('BuyerPaymentManager top-up in flight', () => {
  it('counts a top-up only while it is queued or running, including one that ends without topping up', async () => {
    const manager = newPaymentManager();
    const mux = { sendSpendingAuth: () => {} } as unknown as PaymentMux;
    expect(manager.sellerTimingState(SELLER).mayWaitForPayment).toBe(false);

    // No session to top up: the top-up is skipped.
    const first = manager.topUpReserve(SELLER, mux);
    const second = manager.topUpReserve(SELLER, mux);
    expect(manager.sellerTimingState(SELLER).mayWaitForPayment).toBe(true);
    await Promise.all([first, second]);
    expect(manager.sellerTimingState(SELLER).mayWaitForPayment).toBe(false);
  });
});

describe('BuyerPaymentManager top-up awaiting an answer', () => {
  async function sessionToppedUp() {
    const { manager, mux } = await sessionSignedUpTo(1_000n);
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 100_000_000n, reserved: 0n });
    const oldDeposit = manager.getReserveCeiling(SELLER);
    expect(topUpMark(manager)).toBeUndefined();
    await manager.topUpReserve(SELLER, mux);
    const mark = topUpMark(manager);
    expect(mark).toBeDefined();
    return { manager, mux, oldDeposit, mark: mark! };
  }

  it('keeps a sent top-up marked through an answer the old reserve could take, and clears it on one that needed the top-up', async () => {
    const { manager, oldDeposit, mark } = await sessionToppedUp();

    // A small request sent while the seller had accepted less than the old deposit.
    manager.noteAnsweredAfterTopUp(SELLER, { mark, acceptedAtSend: oldDeposit - 1n });
    expect(topUpMark(manager)).toBe(mark);

    // Sent once the seller had accepted the whole old deposit: it was served on the new reserve.
    manager.noteAnsweredAfterTopUp(SELLER, { mark, acceptedAtSend: oldDeposit });
    expect(topUpMark(manager)).toBeUndefined();
  });

  it('clears the mark when a chain read confirms the top-up, but not for an answer under an older top-up', async () => {
    const { manager, mux, mark: first } = await sessionToppedUp();
    await manager.topUpReserve(SELLER, mux);
    const second = topUpMark(manager);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);

    manager.noteAnsweredAfterTopUp(SELLER, { mark: first, acceptedAtSend: 10n ** 12n });
    expect(topUpMark(manager)).toBe(second);

    await manager.reconcileReserveAmount(SELLER, manager.getReserveCeiling(SELLER));
    expect(topUpMark(manager)).toBeUndefined();
  });

  it('keeps a top-up stacked on another marked through an answer the first one could serve', async () => {
    const { manager, mux, oldDeposit } = await sessionToppedUp();
    const firstCeiling = manager.getReserveCeiling(SELLER);
    expect(firstCeiling).toBeGreaterThan(oldDeposit);
    await manager.topUpReserve(SELLER, mux);
    const second = topUpMark(manager)!;
    expect(second).toBeDefined();

    // Sent once the seller had accepted the deposit before the first top-up: served on the first one.
    manager.noteAnsweredAfterTopUp(SELLER, { mark: second, acceptedAtSend: oldDeposit });
    expect(topUpMark(manager)).toBe(second);

    // Sent once the seller had accepted the first top-up's ceiling: it needed the second one.
    manager.noteAnsweredAfterTopUp(SELLER, { mark: second, acceptedAtSend: firstCeiling });
    expect(topUpMark(manager)).toBeUndefined();
  });

  it('keeps what a top-up was signed over when the same buyer replays it', async () => {
    const { manager, mux, oldDeposit, mark } = await sessionToppedUp();
    await manager.resendPendingReserveAuth(SELLER, mux);
    const replayed = topUpMark(manager);
    expect(replayed).toBeDefined();
    expect(replayed).not.toBe(mark);

    // Sent once the seller had accepted the deposit the top-up was signed over: it needed the top-up.
    manager.noteAnsweredAfterTopUp(SELLER, { mark: replayed!, acceptedAtSend: oldDeposit });
    expect(topUpMark(manager)).toBeUndefined();
  });

  it('marks a pending top-up restored after a restart when it is replayed, and again when the replay signs it anew', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    try {
      const wallet = Wallet.createRandom();
      const store = memoryChannelStore();
      const { manager: beforeRestart, mux } = await sessionSignedUpTo(1_000n, newPaymentManager(wallet, store));
      vi.spyOn(beforeRestart, 'getBalance').mockResolvedValue({ available: 100_000_000n, reserved: 0n });
      const oldDeposit = beforeRestart.getReserveCeiling(SELLER);
      await beforeRestart.topUpReserve(SELLER, mux);

      const manager = newPaymentManager(wallet, store);
      manager.adoptPersistedAuthorization(beforeRestart.getActiveSession(SELLER)!);
      expect(topUpMark(manager)).toBeUndefined();
      await manager.resendPendingReserveAuth(SELLER, mux);
      const mark = topUpMark(manager);
      expect(mark).toBeDefined();
      // What it was stacked on did not survive the restart: an answer cannot show it in use.
      manager.noteAnsweredAfterTopUp(SELLER, { mark: mark!, acceptedAtSend: oldDeposit });
      expect(topUpMark(manager)).toBe(mark);

      // Near its deadline the replay signs a new authorization; that one is marked as sent.
      vi.setSystemTime(1_000_000 + 3_600_000);
      await manager.resendPendingReserveAuth(SELLER, mux);
      expect(topUpMark(manager)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a sent top-up marked past a minute while its authorization holds, and drops the mark when it expires or the session ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    try {
      const { manager, mux } = await sessionToppedUp();
      // The seller may submit the top-up only once its spend reaches its settlement threshold, long after it was sent.
      vi.setSystemTime(1_000_000 + 10 * 60_000);
      expect(manager.sellerTimingState(SELLER)).toMatchObject({ mayWaitForPayment: true, topUp: expect.anything() });

      // Once the authorization's deadline (an hour here) has passed, the seller cannot submit it.
      vi.setSystemTime(1_000_000 + 3_601_000);
      expect(manager.sellerTimingState(SELLER).topUp).toBeUndefined();

      await manager.topUpReserve(SELLER, mux);
      expect(manager.sellerTimingState(SELLER).topUp).toBeDefined();
      manager.cleanupSession(SELLER);
      expect(manager.sellerTimingState(SELLER).topUp).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BuyerPaymentManager seller timing state', () => {
  it('says a request may wait for a payment while the opening reserve, a top-up in flight or a sent top-up is pending', async () => {
    const manager = newPaymentManager();
    const mux = { sendSpendingAuth: () => {}, sendReserveAuth: () => {} } as unknown as PaymentMux;
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 100_000_000n, reserved: 0n });
    expect(manager.sellerTimingState(SELLER)).toEqual({ mayWaitForPayment: false });

    const channelId = await manager.authorizeSpending(SELLER, mux, 10_000n);
    expect(manager.sellerTimingState(SELLER)).toEqual({ mayWaitForPayment: true });
    await manager.handleAuthAck(SELLER, { channelId });
    expect(manager.sellerTimingState(SELLER)).toEqual({ mayWaitForPayment: false });

    const topUp = manager.topUpReserve(SELLER, mux);
    expect(manager.sellerTimingState(SELLER)).toEqual({ mayWaitForPayment: true });
    await topUp;
    expect(manager.sellerTimingState(SELLER)).toEqual({ mayWaitForPayment: true, topUp: { mark: expect.any(Number), acceptedAtSend: 0n } });
  });
});
