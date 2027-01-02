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
import { ChannelsClient, type ChannelInfo } from '../src/payments/evm/channels-client.js';
import type { DepositsClient } from '../src/payments/evm/deposits-client.js';
import { CHANNEL_STATUS, ChannelStore, type StoredChannel } from '../src/payments/channel-store.js';
import { toPeerId } from '../src/types/peer.js';
import { ChannelRpc } from './helpers/channel-rpc.js';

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
  /** The time of the latest block, in seconds. By default from before the test, as of an RPC that is behind. */
  let latestTime: () => number;
  /** Runs before each chain read of a channel. */
  let beforeRead: (channelId: string) => Promise<void> | void;
  const wallet = Wallet.createRandom();
  const identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet };
  const conn = { send: vi.fn(), sendControlFrame: vi.fn() } as unknown as Parameters<BuyerPaymentNegotiator['applyExternalSpendingAuth']>[1] & Record<'send' | 'sendControlFrame', ReturnType<typeof vi.fn>>;
  const mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;

  const chainReader = (read: (channelId: string, blockHash?: string) => Promise<ChannelInfo>) => ({
    getSession: read,
    getFinalizedBlock: async () => ({ number: 1, hash: `0x${'f1'.repeat(32)}`, timeSec: blockTime() }),
    getLatestBlock: async () => ({ number: 2, hash: `0x${'f2'.repeat(32)}`, timeSec: latestTime() }),
  });

  const configOf = (overrides: Partial<BuyerPaymentConfig> = {}): BuyerPaymentConfig => ({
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
  });

  /** A buyer process on the same store: calling it again is a restart. */
  function startBuyer(overrides: Partial<BuyerPaymentConfig> = {}, buyer: unknown = identity): void {
    // Optional, so that these tests run (and fail) on a buyer without the setting.
    manager?.close?.();
    manager = new BuyerPaymentManager(buyer as never, configOf(overrides), store);
    vi.spyOn(manager, 'getBalance').mockImplementation(() => deposits());
    manager.setChannelReader?.(chainReader(async (channelId, blockHash) => {
      await beforeRead(channelId);
      const channel = (blockHash === undefined ? undefined : finalized.get(channelId)) ?? chain.get(channelId);
      if (!channel) throw new Error('RPC unavailable');
      return { buyer: wallet.address, seller: `0x${'22'.repeat(20)}`, deposit: STEP, settled: 0n, ...channel } as ChannelInfo;
    }));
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
    latestTime = () => 1;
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

  /** A promise and the function that resolves it. */
  function gate(): { opened: Promise<void>; open: () => void } {
    let open = (): void => {};
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { opened, open };
  }

  /** From now on the store shows a write only once `land` was called, in the order they were made, as an asynchronous one may. */
  function delayWrites({ flush = true } = {}): { begun: () => Promise<void>; land: () => void } {
    const { opened, open: land } = gate();
    const real = store;
    let last: Promise<unknown> = opened;
    let writes = 0;
    const queued = (write: () => void): Promise<void> => {
      writes += 1;
      const landed = last.then(write);
      last = landed;
      return landed;
    };
    store = Object.create(real, {
      commitAuthorization: { value: (...args: Parameters<ChannelStore['commitAuthorization']>) => queued(() => real.commitAuthorization(...args)) },
      upsertChannel: { value: (channel: StoredChannel) => { void queued(() => real.upsertChannel(channel)); } },
      ...(flush ? { flush: { value: () => last } } : {}),
    }) as ChannelStore;
    return { begun: () => vi.waitFor(() => expect(writes).toBeGreaterThan(0)), land };
  }

  /** The next signature waits, once asked for, until `finish`. */
  function holdSigning(): { signing: Promise<void>; finish: () => void } {
    const { opened: signing, open: started } = gate();
    const { opened: finished, open: finish } = gate();
    const sign = wallet.signTypedData.bind(wallet);
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      started();
      await finished;
      return sign(...args);
    });
    return { signing, finish };
  }

  /** The next authorization waits, once its write has begun, until `finish`. */
  function holdStoring(): { storing: Promise<void>; finish: () => void } {
    const { opened: storing, open: started } = gate();
    const { opened: finished, open: finish } = gate();
    const commit = store.commitAuthorization.bind(store);
    vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
      started();
      await finished;
      commit(...args);
    }) as never);
    return { storing, finish };
  }

  /** SQLite refuses every change of a stored channel until the returned function is called. */
  function failUpdates(): () => void {
    const db = (store as unknown as { _db: { exec: (sql: string) => void } })._db;
    db.exec("CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON payment_channels BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    return () => db.exec('DROP TRIGGER fail_update');
  }

  /** SQLite refuses only the next authorization for which `when` holds. */
  function failOnce(when: (channel: StoredChannel) => boolean): void {
    const commit = store.commitAuthorization.bind(store);
    let failed = false;
    vi.spyOn(store, 'commitAuthorization').mockImplementation((channel, services) => {
      if (failed || !when(channel)) return commit(channel, services);
      failed = true;
      const resume = failUpdates();
      try {
        return commit(channel, services);
      } finally {
        resume();
      }
    });
  }

  /** Copies the store after each authorization it takes: what a crash right then would leave. */
  function copyAfterEachWrite(): string[] {
    const copies: string[] = [];
    const commit = store.commitAuthorization.bind(store);
    vi.spyOn(store, 'commitAuthorization').mockImplementation((channel, services) => {
      commit(channel, services);
      const copy = mkdtempSync(join(dir, 'copy-'));
      (store as unknown as { _db: { prepare: (sql: string) => { run: (path: string) => void } } })._db.prepare('VACUUM INTO ?').run(join(copy, 'sessions.db'));
      copies.push(copy);
    });
    return copies;
  }

  /** Restarts the buyer on a copy of its store. */
  function restartOn(copy: string, overrides: Partial<BuyerPaymentConfig>): void {
    manager.close();
    store.close();
    store = new ChannelStore(copy);
    startBuyer(overrides);
  }

  /** Lets everything that waits for nothing outside go on. */
  const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 20); });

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

  it('counts what its wallet signed under another spelling of the address', async () => {
    const a = await open(SELLER_A);
    await prompt(SELLER_A, a, STEP);
    manager.close?.();
    store.close();
    store = new ChannelStore(dir);
    const lowercase = { address: wallet.address.toLowerCase(), signTypedData: wallet.signTypedData.bind(wallet) };
    startBuyer({}, { ...identity, wallet: lowercase });
    expect(manager.getActiveSession(SELLER_A)?.sessionId).toBe(a);
    expect(await manager.reserveBudgetLeft()).toBe(200_000n);
    await expectRefused(() => open(SELLER_B));
  });

  describe('on a store that shows a write only once it has landed', () => {
    it('keeps a spend that was signed while a chain read of the channel is stored', async () => {
      startBuyer({ maxTotalBudgetUsdc: undefined });
      const [a, b] = [await open(SELLER_A), await open(SELLER_B)];
      const { begun, land } = delayWrites();
      startBuyer();
      const spend = prompt(SELLER_A, a, STEP);
      await begun();
      const read = manager.reconcileReserveAmount(SELLER_A, STEP);
      await settle();
      land();
      await Promise.all([spend, read]);
      expect(store.getChannel(a)).toMatchObject({ authMax: '300000', latestSpendingAuthSig: sent.at(-1)!.spendingAuthSig });
      await prompt(SELLER_B, b, STEP);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(200_000n);
    });

    it('keeps a spend that was signed while the tokens of a response are stored', async () => {
      const a = await open(SELLER_A);
      const { begun, land } = delayWrites();
      startBuyer();
      const spend = prompt(SELLER_A, a, 10_000n);
      await begun();
      manager.recordAndPersistTokens(SELLER_A, 10, 5);
      land();
      await spend;
      await vi.waitFor(() => expect(store.getChannel(a)).toMatchObject({ tokensDelivered: '10' }));
      expect(store.getChannel(a)).toMatchObject({ authMax: '10000', latestSpendingAuthSig: sent.at(-1)!.spendingAuthSig });
    });

    it('keeps a spend while a closed buyer on the same store still gets the tokens of a response', async () => {
      startBuyer({ maxTotalBudgetUsdc: undefined });
      const [a, b] = [await open(SELLER_A), await open(SELLER_B)];
      const { begun, land } = delayWrites();
      startBuyer();
      const closed = manager;
      startBuyer();
      const spend = prompt(SELLER_A, a, STEP);
      await begun();
      closed.recordAndPersistTokens(SELLER_A, 10, 5);
      land();
      await spend;
      await settle();
      expect(store.getChannel(a)).toMatchObject({ authMax: '300000' });
      await prompt(SELLER_B, b, STEP);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(200_000n);
    });

    it.each([true, false])('keeps the highest reserve of a buyer without the cap when the opening is sent again during a top-up, with flush: %s', async (flush) => {
      startBuyer({ maxTotalBudgetUsdc: undefined });
      const a = await open(SELLER_A);
      const { begun, land } = delayWrites({ flush });
      startBuyer({ maxTotalBudgetUsdc: undefined });
      const topUp = manager.topUpReserve(SELLER_A, mux);
      await begun();
      const replay = manager.resendReserveAuth(SELLER_A, mux);
      await settle();
      land();
      await Promise.all([topUp, replay]);
      const auths = sent.filter((auth) => auth.reserveMaxAmount !== undefined);
      expect(auths.map((auth) => auth.reserveMaxAmount)).toEqual(['300000', '600000', '300000']);
      expect(store.getChannel(a)).toMatchObject({
        reserveMaxAmount: '300000', highestReserveAmount: '600000', deadline: Math.max(...auths.map((auth) => auth.reserveDeadline!)),
      });
      startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
      expect(await manager.reserveBudgetLeft()).toBe(0n);
    });

    it.each(['locally', 'by the chain'])('keeps a channel retired that is retired %s while its deposit is stored', async (by) => {
      const a = await open(SELLER_A);
      const { begun, land } = delayWrites();
      startBuyer();
      const check = manager.reconcileReserveAmount(SELLER_A, 400_000n);
      let pass: Promise<unknown> | undefined;
      await begun();
      if (by === 'locally') {
        manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 10_000n);
      } else {
        chain.set(a, { buyer: wallet.address, status: CLOSED, deposit: 400_000n, settled: 10_000n });
        pass = startNegotiator().reconcileChannelsWithChain();
      }
      const retired = { status: CHANNEL_STATUS.SETTLED, settledAmount: '10000' };
      await vi.waitFor(() => expect(store.getChannel(a)).toMatchObject(retired));
      land();
      await Promise.all([check, pass]);
      await settle();
      expect(store.getChannel(a)).toMatchObject({ ...retired, highestReserveAmount: '400000' });
    });

    it('keeps a channel retired on a store that shows its status only once flushed, with another write waiting', async () => {
      const a = await open(SELLER_A);
      const real = store;
      const { opened: landed, open: land } = gate();
      const writes: Array<() => void> = [];
      const flush = async (): Promise<void> => {
        const batch = writes.splice(0);
        await landed;
        for (const write of batch) write();
      };
      store = Object.create(real, {
        commitAuthorization: { value: (...args: Parameters<ChannelStore['commitAuthorization']>) => { writes.push(() => real.commitAuthorization(...args)); return flush(); } },
        updateChannelStatus: { value: (...args: Parameters<ChannelStore['updateChannelStatus']>) => { writes.push(() => real.updateChannelStatus(...args)); } },
        flush: { value: flush },
      }) as ChannelStore;
      startBuyer({ maxTotalBudgetUsdc: 1_000_000n });
      const reads = [600_000n, 900_000n].map((deposit) => manager.reconcileReserveAmount(SELLER_A, deposit));
      await settle();
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 10_000n);
      land();
      await Promise.all(reads);
      const settled = { status: CHANNEL_STATUS.SETTLED, settledAmount: '10000', highestReserveAmount: '900000' };
      expect(real.getChannel(a)).toMatchObject(settled);
      await flush();
      expect(real.getChannel(a)).toMatchObject(settled);
    });

    it('does not send a top-up of a channel that is retired while it is stored', async () => {
      const a = await open(SELLER_A);
      const { begun, land } = delayWrites();
      startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
      const topUp = manager.topUpReserve(SELLER_A, mux);
      await begun();
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 10_000n);
      land();
      await topUp;
      expect(sent).toHaveLength(1);
      expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(false);
      expect(store.getChannel(a)).toMatchObject({ status: CHANNEL_STATUS.SETTLED });
    });

    it('leaves nothing under way once closed when a channel was retired during a write', async () => {
      const a = await open(SELLER_A);
      const write = manager.reconcileReserveAmount(SELLER_A, STEP);
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 10_000n);
      await write;
      startBuyer();
      expect(store.getChannel(a)).toMatchObject({ status: CHANNEL_STATUS.SETTLED, settledAmount: '10000' });
    });

    it.each(['spend', 'top-up'])('keeps counting a top-up that overlaps a spend, the %s first', async (first) => {
      const config = { maxReserveAmountUsdc: 200_000n };
      startBuyer(config);
      const a = await open(SELLER_A, 200_000n);
      const { begun, land } = delayWrites();
      startBuyer(config);
      const steps = [() => prompt(SELLER_A, a, 10_000n), () => manager.topUpReserve(SELLER_A, mux)];
      if (first === 'top-up') steps.reverse();
      const running = [steps[0]!()];
      await begun();
      running.push(steps[1]!());
      await settle();
      land();
      await Promise.all(running);
      expect(store.getChannel(a)).toMatchObject({ authMax: '10000', reserveMaxAmount: '400000' });
      startBuyer(config);
      await expectRefused(() => open(SELLER_B, 200_000n));
    });
  });

  it.each([CAP, undefined])('stores nothing new once closed with cap %s, only what it was signing', async (maxTotalBudgetUsdc) => {
    startBuyer({ maxTotalBudgetUsdc });
    const a = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    const before = store.getChannel(a);
    const { opened: signing, open: started } = gate();
    const { opened: finished, open: finish } = gate();
    const sign = wallet.signTypedData.bind(wallet);
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      started();
      await finished;
      return sign(...args);
    });
    const opening = manager.authorizeSpending(SELLER_B, mux, 10_000n, 200_000n);
    await signing;
    manager.close();
    await manager.handleAuthAck(SELLER_A, { channelId: a });
    await manager.reconcileReserveAmount(SELLER_A, STEP);
    manager.recordAndPersistTokens(SELLER_A, 10, 5);
    expect(store.getChannel(a)).toEqual(before);
    finish();
    expect(store.getChannel(await opening)).toMatchObject({ reserveMaxAmount: '200000' });
    expect(sent).toHaveLength(2);
  });

  it('signs no more than the opening when it is replayed over a pending top-up during a deposit read', async () => {
    startBuyer({ maxReserveAmountUsdc: 200_000n });
    const a = await open(SELLER_A, 200_000n);
    await manager.topUpReserve(SELLER_A, mux);
    manager.setChannelDepositReader(async () => {
      await manager.resendReserveAuth(SELLER_A, mux);
      await manager.handleAuthAck(SELLER_A, { channelId: a });
      return 200_000n;
    });
    await prompt(SELLER_A, a, 300_000n);
    expect(manager.getCumulativeAmount(SELLER_A)).toBe(200_000n);
  });

  it('keeps the seller\'s confirmation when a replay of the opening is refused', async () => {
    await open(SELLER_A);
    deposits = async () => { throw new Error('RPC unavailable'); };
    await expectRefused(() => manager.resendReserveAuth(SELLER_A, mux), 'chain-rpc-unavailable');
    expect(manager.isAuthorized(SELLER_A)).toBe(true);

    deposits = async () => ({ available: 100_000_000n, reserved: 0n });
    await manager.resendReserveAuth(SELLER_A, mux);
    expect(manager.isAuthorized(SELLER_A)).toBe(false);
  });

  describe('with a top-up that was sent, but not stored as sent', () => {
    const config = { maxTotalBudgetUsdc: 3n * STEP };
    let a: string;
    beforeEach(async () => {
      startBuyer(config);
      a = await open(SELLER_A);
      chain.set(a, { status: OPEN, deposit: STEP });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 100_000 });
    });

    it.each(['its write fails', 'the process ends'])('counts it and sends it again after a restart when %s', async (why) => {
      const copies = why === 'the process ends' ? copyAfterEachWrite() : [];
      const db = (store as unknown as { _db: { exec: (sql: string) => void } })._db;
      const sending = vi.spyOn(mux, 'sendSpendingAuth').mockImplementationOnce((auth) => {
        sent.push(auth);
        if (why === 'its write fails') db.exec("CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON payment_channels BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      });
      await manager.topUpReserve(SELLER_A, mux);
      sending.mockRestore();
      const topUp = sent.at(-1)!;
      expect(topUp).toMatchObject({ channelId: a, reserveMaxAmount: '600000' });
      expect(manager.getReserveCeiling(SELLER_A)).toBe(2n * STEP);
      if (why === 'its write fails') {
        db.exec('DROP TRIGGER fail_update');
        startBuyer(config);
      } else {
        restartOn(copies[0]!, config);
      }

      expect(await manager.reserveBudgetLeft()).toBe(STEP);
      expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(true);
      const negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      const before = sent.length;
      deposits = async () => ({ available: 100_000_000n, reserved: STEP });
      expect(await negotiate(SELLER_A, { channelId: a, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0' }, negotiator)).toMatchObject({ action: 'retry' });
      expect(sent.slice(before).filter((auth) => auth.reserveMaxAmount)).toMatchObject([
        { reserveMaxAmount: '600000', reserveDeadline: topUp.reserveDeadline, spendingAuthSig: topUp.spendingAuthSig },
      ]);
      // It lands.
      await manager.reconcileReserveAmount(SELLER_A, 2n * STEP);
      expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(false);
      expect(await manager.reserveBudgetLeft()).toBe(STEP);
    });
  });

  describe('with an open channel that holds more than the buyer knows', () => {
    const HELD = 900_000n;
    const config = { maxTotalBudgetUsdc: 1_000_000n };
    const down = async (): Promise<never> => { throw new Error('RPC unavailable'); };
    let a: string;
    beforeEach(async () => {
      startBuyer(config);
      a = await open(SELLER_A);
      chain.set(a, { status: OPEN, deposit: STEP });
    });
    /** The same after a restart. */
    function openAfterRestart(deposit: bigint): Promise<string | undefined> {
      startBuyer(config);
      return openAfterRead(deposit);
    }
    /** What the buyer opens with for another seller, with the RPC behind again. */
    async function openAfterRead(deposit: bigint): Promise<string | undefined> {
      chain.set(a, { status: OPEN, deposit });
      deposits = async () => ({ available: 100_000_000n, reserved: 0n });
      const before = sent.length;
      const negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      expect(await negotiate(SELLER_B, {}, negotiator)).toMatchObject({ action: 'retry' });
      return sent[before]?.reserveMaxAmount;
    }

    it.each(['a stacked top-up', 'a 402', 'a check of the budget'])('keeps its deposit when the first write fails and the balance cannot be read next: %s', async (by) => {
      if (by !== 'a check of the budget') await manager.topUpReserve(SELLER_A, mux);
      else manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
      const negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      chain.set(a, { status: OPEN, deposit: HELD });
      failOnce((channel) => channel.highestReserveAmount === '900000' || channel.confirmedReserveAmount === '900000');
      if (by === 'a check of the budget') await manager.reserveBudgetLeft().catch(() => {});
      else {
        deposits = down;
        const before = sent.length;
        if (by === 'a 402') await negotiate(SELLER_A, { channelId: a, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0' }, negotiator).catch(() => {});
        else await expect(manager.topUpReserve(SELLER_A, mux)).rejects.toMatchObject({ code: 'chain-rpc-unavailable' });
        expect(sent).toHaveLength(before);
      }
      expect(store.getChannel(a)).toMatchObject({ highestReserveAmount: '900000' });
      expect(await openAfterRestart(by === 'a check of the budget' ? STEP : 2n * STEP)).toBe('100000');
    });

    it('keeps the deposit a check of the channels showed', async () => {
      chain.set(a, { status: OPEN, deposit: HELD, buyer: wallet.address });
      expect(await startNegotiator().reconcileChannelsWithChain()).toEqual({ retired: [], unchecked: 0 });
      expect(store.getChannel(a)).toMatchObject({ highestReserveAmount: '900000', status: CHANNEL_STATUS.ACTIVE });
      deposits = down;
      await expectRefused(() => open(SELLER_B), 'chain-rpc-unavailable');
      expect(await openAfterRestart(STEP)).toBe('100000');
    });

    it('keeps the deposit a top-up read of a channel that was retired meanwhile', async () => {
      await manager.topUpReserve(SELLER_A, mux);
      manager.setChannelDepositReader(async () => {
        manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
        return HELD;
      });
      const before = sent.length;
      await manager.topUpReserve(SELLER_A, mux);
      expect(sent).toHaveLength(before);
      expect(await openAfterRead(2n * STEP)).toBe('100000');
      expect(store.getChannel(a)).toMatchObject({ highestReserveAmount: '900000' });
    });

    it('takes no deposit of a channel of another buyer from a check of the channels', async () => {
      chain.set(a, { status: OPEN, deposit: HELD, buyer: `0x${'99'.repeat(20)}` });
      expect(await startNegotiator().reconcileChannelsWithChain()).toEqual({ retired: [], unchecked: 1 });
      expect(store.getChannel(a)).toMatchObject({ highestReserveAmount: '300000' });
    });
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

  it('refuses a one-off plan that opens with more than its price, before anything is signed', async () => {
    const sign = vi.spyOn(wallet, 'signTypedData');
    manager.trackRequestBilling('video', {
      context: { sellerPeerId: SELLER_B, service: 'video-model', provider: 'venice', serviceApiProtocol: 'venice-video', unitLimits: { video_generations: 1 } },
      requestFacts: { kind: 'video', video: { protocol: 'venice-video', action: 'create' } },
      unitModel: { version: 1, components: [{ unit: 'video_generations', priceUsd: 0.25 }] },
      estimatedCostUsdc: 250_000n,
    } as never);
    await expectRefused(() => manager.openOneOffChannel(SELLER_B, 'video', {
      openingReserveAmount: '600000', requiredCumulativeAmount: '0', requestCost: '250000',
    }, mux), 'buyer-session-state');
    expect(sign).not.toHaveBeenCalled();
    expect(await manager.reserveBudgetLeft()).toBe(CAP);
  });

  it('counts a retired channel again when its deadline changed after it was read as missing', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const channelId = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    vi.setSystemTime(start + 5_000_000);
    chain.set(channelId, NO_CHANNEL);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    expect(await manager.reserveBudgetLeft()).toBe(CAP);

    store.upsertChannel({ ...store.getChannel(channelId)!, latestReserveDeadline: Math.floor(Date.now() / 1000) + 900 });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  it('records a reserve the chain shows above the cap, and signs nothing more', async () => {
    const channelId = await open(SELLER_A, STEP);
    await manager.reconcileReserveAmount(SELLER_A, CAP + STEP);
    expect(store.getChannel(channelId)).toMatchObject({ confirmedReserveAmount: (CAP + STEP).toString() });
    expect(await manager.reserveBudgetLeft()).toBe(0n);
    await expectRefused(() => open(SELLER_B, 1n));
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

  describe('with many channels that were closed', () => {
    const sellers = Array.from({ length: 10 }, (_, i) => toPeerId(`${i}f`.repeat(20)));
    const reads: string[] = [];
    let closed: string[];
    beforeEach(async () => {
      closed = [];
      for (const seller of sellers) closed.push(await open(seller, 50_000n));
      for (const id of closed) chain.set(id, { status: CLOSED, deposit: 50_000n, settled: 10_000n });
      for (const seller of sellers) manager.retireSession(seller, CHANNEL_STATUS.GHOST);
      reads.length = 0;
      beforeRead = (id) => { reads.push(id); };
    });

    it('reads each only once, also after a restart', async () => {
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 100_000n);
      expect(reads.sort()).toEqual([...closed].sort());
      reads.length = 0;
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 100_000n);
      expect(reads).toEqual([]);
    });

    it.each([['chain', { chainId: 31338 }], ['Channels contract', { channelsContractAddress: `0x${'c0'.repeat(20)}` }]])('takes no cost read from another %s', async (_name, other) => {
      await manager.reserveBudgetLeft();
      chain.clear();
      startBuyer(other);
      expect(await manager.reserveBudgetLeft()).toBe(0n);
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 100_000n);
    });

    it('stores no cost of a close that is not final, or of a channel the chain does not have', async () => {
      for (const id of closed) finalized.set(id, { status: OPEN, deposit: 50_000n });
      finalized.set(closed[0]!, NO_CHANNEL);
      await manager.reserveBudgetLeft();
      for (const id of closed) expect(store.getChannel(id)!.finalCost).toBeUndefined();
    });

    it('reads four at a time', async () => {
      let [running, highest] = [0, 0];
      beforeRead = async () => {
        running += 1;
        highest = Math.max(highest, running);
        await settle();
        running -= 1;
      };
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 100_000n);
      expect(highest).toBe(4);
    });
  });

  it('counts a closed channel with what it cost while an older open one of its seller keeps it active', async () => {
    const older = await open(SELLER_A, 100_000n);
    store.upsertChannel({ ...store.getChannel(older)!, createdAt: 1 });
    const newer = await open(SELLER_A, 200_000n);
    chain.set(older, { status: OPEN, deposit: 100_000n });
    chain.set(newer, { status: CLOSED, deposit: 200_000n, settled: 50_000n });
    await startNegotiator().reconcileChannelsWithChain();
    expect([older, newer].map((id) => store.getChannel(id)!.status)).toEqual([CHANNEL_STATUS.ACTIVE, CHANNEL_STATUS.ACTIVE]);
    // Its close is not final yet.
    startBuyer();
    finalized.set(newer, { status: OPEN, deposit: 200_000n });
    await expectRefused(() => open(SELLER_B));
    finalized.clear();
    await open(SELLER_B);
    expect(await manager.reserveBudgetLeft()).toBe(CAP - 100_000n - 50_000n - STEP);
  });

  describe('with one live channel that was closed without this buyer noticing', () => {
    const whole = { maxTotalBudgetUsdc: 1_000_000n, maxReserveAmountUsdc: 1_000_000n };
    let channelId: string;
    beforeEach(async () => {
      startBuyer(whole);
      channelId = await open(SELLER_A, 1_000_000n);
      chain.set(channelId, { status: CLOSED, deposit: 1_000_000n, settled: 100_000n });
    });

    it.each([['known', 1_000_000n], ['uncertain', 3_000_000n]])('counts it with what it settled before it refuses another reserve, its own being %s', async (reserve, maxTotalBudgetUsdc) => {
      if (reserve === 'uncertain') store.upsertChannel({ ...store.getChannel(channelId)!, reserveUncertain: true });
      startBuyer({ ...whole, maxTotalBudgetUsdc });
      // The close is not final yet.
      finalized.set(channelId, { status: OPEN, deposit: 1_000_000n });
      await expectRefused(() => open(SELLER_B, 900_000n));
      finalized.clear();
      await open(SELLER_B, 900_000n);
      expect(await manager.reserveBudgetLeft()).toBe(maxTotalBudgetUsdc - 1_000_000n);
      expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.ACTIVE, finalCost: { settledAmount: '100000' } });
      expect(manager.getActiveSession(SELLER_A)?.sessionId).toBe(channelId);
    });

    it('opens the next channel with what it left after a 402', async () => {
      const negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      expect(await negotiate(SELLER_B, {}, negotiator)).toMatchObject({ action: 'retry' });
      expect(sent.at(-1)).toMatchObject({ reserveMaxAmount: '900000' });
    });
  });

  it('reads no live channel while the next reserve fits', async () => {
    const live = await open(SELLER_A, 100_000n);
    const reads: string[] = [];
    beforeRead = (id) => { reads.push(id); };
    await open(SELLER_B);
    expect(reads).toEqual([]);
    await expectRefused(() => open(toPeerId('cc'.repeat(20))));
    expect(reads).toContain(live);
  });

  it('frees nothing on the word of a fallback RPC that has another block at the finalized height', async () => {
    const a = await open(SELLER_A);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 0n);
    const closed = { buyer: wallet.address, deposit: STEP, settled: 10_000n, status: CLOSED };
    const at = { number: 1234, timeSec: blockTime() };
    const first = await new ChannelRpc({ ...at, hash: `0x${'aa'.repeat(32)}`, channel: { ...closed, settled: 200_000n } }).listen();
    const second = await new ChannelRpc({ ...at, hash: `0x${'bb'.repeat(32)}`, channel: closed }).listen();
    try {
      manager.setChannelReader(new ChannelsClient({
        rpcUrl: first.url, fallbackRpcUrls: [second.url], contractAddress: `0x${'cc'.repeat(20)}`, evmChainId: 31337,
      }));
      first.callsFail = true;
      expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
      await expectRefused(() => open(SELLER_B));
      expect(second.asked.length).toBeGreaterThan(0);
      first.callsFail = false;
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 200_000n);
      expect(store.getChannel(a)).toMatchObject({ highestReserveAmount: STEP.toString() });
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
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
    expect(await manager.resendPendingReserveAuth(SELLER_A, mux)).toBe(manager.getActiveSession(SELLER_A)?.sessionId);
    expect(sent).toHaveLength(before);
    expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(false);
  });

  it('replays no pending top-up of a channel that was retired while the budget was checked', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    chain.set(await open(SELLER_A), { status: OPEN });
    await manager.topUpReserve(SELLER_A, mux);
    deposits = async () => {
      manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
      return { available: 100_000_000n, reserved: 0n };
    };
    await expectRefused(() => manager.resendPendingReserveAuth(SELLER_A, mux), 'buyer-session-state');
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
    // With the cap set later, nothing says what it reserved, and it can still land.
    chain.set(channelId, NO_CHANNEL);
    startBuyer();
    await expectRefused(() => open(SELLER_A, 1n));
  });

  describe.each(['an older version', 'a payment signed elsewhere'])('with a channel from before the cap, stored by %s without its highest reserve', (by) => {
    const config = { maxTotalBudgetUsdc: 2n * STEP };
    let legacy: string;
    beforeEach(async () => {
      startBuyer({ maxTotalBudgetUsdc: undefined });
      if (by === 'an older version') {
        legacy = await open(SELLER_B);
        store.upsertChannel({ ...store.getChannel(legacy)!, highestReserveAmount: undefined });
      } else {
        legacy = `0x${'44'.repeat(32)}`;
        await startNegotiator().applyExternalSpendingAuth(peer, conn, btoa(JSON.stringify({
          channelId: legacy, cumulativeAmount: '1', metadataHash: `0x${'00'.repeat(32)}`, metadata: '0x', spendingAuthSig: `0x${'33'.repeat(65)}`,
        })));
      }
      chain.set(legacy, { status: OPEN, deposit: STEP });
      startBuyer(config);
    });

    it.each(['active', 'retired'])('signs no reserve on the word of an RPC that is behind a top-up that landed, %s', async (status) => {
      if (status === 'retired') manager.retireSession(SELLER_B, CHANNEL_STATUS.GHOST);
      // It holds 600000. What the RPC answers is still the opening deposit, which would leave 300000.
      await expectRefused(() => open(SELLER_A));
      await expectRefused(() => open(SELLER_A, 1n));
      await expectRefused(() => negotiate(SELLER_A));
      await expectRefused(() => manager.reserveBudgetLeft());
      // Also once the buyer has read and stored what the chain shows, and after a restart.
      await manager.reconcileReserveAmount(SELLER_B, 2n * STEP);
      await startNegotiator().reconcileChannelsWithChain();
      startBuyer(config);
      await expectRefused(() => open(SELLER_A, 1n));
    });

    it('signs none once it is closed until the close is final, then counts what it cost', async () => {
      chain.set(legacy, { status: CLOSED, deposit: 2n * STEP, settled: 10_000n });
      finalized.set(legacy, { status: OPEN, deposit: STEP });
      await expectRefused(() => open(SELLER_A));
      manager.retireSession(SELLER_B, CHANNEL_STATUS.SETTLED, 10_000n);
      await expectRefused(() => open(SELLER_A));
      finalized.delete(legacy);
      expect(await manager.reserveBudgetLeft()).toBe(2n * STEP - 10_000n);
      await open(SELLER_A);
      // A final close needs no second read.
      chain.delete(legacy);
      expect(await manager.reserveBudgetLeft()).toBe(STEP - 10_000n);
    });

    it('says how to close it, also when it belongs to a named buyer wallet', async () => {
      await expect(open(SELLER_A)).rejects.toThrow(/"antseed buyer channels close".* default buyer wallet.* named buyer wallet, .*Console.* requestClose and then withdraw .* authorized wallet/);
    });

    it('still signs what is owed on it and closes it, but does not top it up', async () => {
      await manager.handleNeedAuth(SELLER_B, {
        channelId: legacy, requiredCumulativeAmount: '290000', currentAcceptedCumulative: '1', deposit: STEP.toString(),
      }, mux);
      expect(sent.at(-1)).toMatchObject({ channelId: legacy, cumulativeAmount: '290000' });
      expect(sent.at(-1)!.reserveMaxAmount).toBeUndefined();
      await expectRefused(() => manager.topUpReserve(SELLER_B, mux));
      expect(await manager.buildCloseChannelRequest(SELLER_B)).toMatchObject({ channelId: legacy, cumulativeAmount: '290000' });
      // Having signed on it does not make its reserve known.
      startBuyer(config);
      await expectRefused(() => open(SELLER_A, 1n));
    });
  });

  describe('with a retired channel that holds more than the buyer knows', () => {
    const HELD = 900_000n;
    const config = { maxTotalBudgetUsdc: 1_000_000n };
    let held: string;
    beforeEach(async () => {
      held = await open(SELLER_B);
      manager.retireSession(SELLER_B, CHANNEL_STATUS.GHOST);
      chain.set(held, { status: OPEN, deposit: STEP });
      startBuyer(config);
    });

    it.each(['in the same run', 'after a restart'])('keeps the finalized deposit when the latest block cannot be read, %s', async (next) => {
      finalized.set(held, { status: OPEN, deposit: HELD });
      chain.delete(held);
      await expectRefused(() => open(SELLER_A));
      // From now on the RPC is behind.
      finalized.delete(held);
      chain.set(held, { status: OPEN, deposit: STEP });
      if (next === 'after a restart') startBuyer(config);
      await expectRefused(() => open(SELLER_A));
      expect(store.getChannel(held)).toMatchObject({ highestReserveAmount: '900000' });
    });

    it('counts a finalized deposit while another check reads an older block', async () => {
      const { opened: waiting, open: wait } = gate();
      const { opened: read, open: finish } = gate();
      const hashes = ['0a', '0b'].map((byte) => `0x${byte.repeat(32)}`);
      let checks = 0;
      manager.setChannelReader({
        getFinalizedBlock: async () => ({ number: 100 + checks, hash: hashes[checks++]!, timeSec: blockTime() }),
        getSession: async (_id, blockHash) => {
          if (blockHash === hashes[0]) {
            wait();
            await read;
          }
          return { ...NO_CHANNEL, buyer: wallet.address, status: OPEN, deposit: blockHash === hashes[0] ? STEP : HELD } as ChannelInfo;
        },
      });
      const first = manager.reserveBudgetLeft();
      await waiting;
      await expectRefused(() => open(SELLER_A));
      finish();
      expect(await first).toBe(100_000n);
      expect(store.getChannel(held)).toMatchObject({ highestReserveAmount: '900000' });
    });

    it('counts a deposit while it is still being stored', async () => {
      const { begun, land } = delayWrites();
      startBuyer(config);
      chain.set(held, { status: OPEN, deposit: HELD });
      const first = manager.reserveBudgetLeft();
      await begun();
      chain.set(held, { status: OPEN, deposit: STEP });
      const second = expectRefused(() => open(SELLER_A));
      await settle();
      land();
      await second;
      expect(await first).toBe(100_000n);
    });

    it('counts a deposit that could not be stored, and stores it at the next check', async () => {
      chain.set(held, { status: OPEN, deposit: HELD });
      const commit = vi.spyOn(store, 'commitAuthorization').mockImplementation(() => { throw new Error('disk full'); });
      await expectRefused(() => open(SELLER_A));
      commit.mockRestore();
      chain.set(held, { status: OPEN, deposit: STEP });
      await expectRefused(() => open(SELLER_A));
      expect(store.getChannel(held)).toMatchObject({ highestReserveAmount: '900000' });
    });

    it('counts a finalized deposit above a known reserve also while it cannot be stored', async () => {
      store.upsertChannel({ ...store.getChannel(held)!, highestReserveAmount: STEP.toString() });
      chain.set(held, { status: OPEN, deposit: HELD });
      const resume = failUpdates();
      await expectRefused(() => open(SELLER_A));
      expect(store.getChannel(held)).toMatchObject({ highestReserveAmount: '300000' });
      resume();
    });

    it('counts a deposit that a 402 recovery saw but could not store', async () => {
      startBuyer({ ...config, maxTotalBudgetUsdc: undefined });
      const other = await open(SELLER_A);
      chain.set(other, { status: OPEN, deposit: STEP });
      startBuyer(config);
      expect(await manager.reserveBudgetLeft()).toBe(400_000n);
      vi.spyOn(store, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); });
      await expect(manager.reconcileReserveAmount(SELLER_A, 2n * STEP)).rejects.toThrow('disk full');
      expect(await manager.reserveBudgetLeft()).toBe(100_000n);
    });

    it.each(['stored', 'read'])('counts the finalized deposit of the next channel when that of one could not be %s', async (failing) => {
      const larger = { maxTotalBudgetUsdc: 1_400_000n };
      startBuyer(larger);
      await open(SELLER_A);
      manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
      startBuyer(larger);
      const [first, second] = store.getBuyerPaymentChannels(wallet.address).map((row) => row.sessionId) as [string, string];
      for (const id of [first, second]) chain.set(id, { status: OPEN, deposit: STEP });
      finalized.set(first, { status: OPEN, deposit: 400_000n });
      finalized.set(second, { status: OPEN, deposit: HELD });
      if (failing === 'stored') {
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); });
      } else {
        beforeRead = (id) => {
          if (id !== first) return;
          beforeRead = () => {};
          throw new Error('RPC unavailable');
        };
      }
      await expectRefused(() => open(toPeerId('cc'.repeat(20))));
      expect(store.getChannel(second)).toMatchObject({ highestReserveAmount: '900000' });
    });

    /** The chain shows the higher deposit, to a budget check or to the recovery of a 402. */
    async function see(by: string): Promise<void> {
      if (by === 'a 402') return manager.reconcileReserveAmount(SELLER_B, HELD);
      finalized.set(held, { status: OPEN, deposit: HELD });
      await manager.reserveBudgetLeft();
    }

    function activate(): void {
      store.upsertChannel({ ...store.getChannel(held)!, status: CHANNEL_STATUS.ACTIVE });
      startBuyer(config);
    }

    it.each(['the finalized block', 'a 402'])('does not send an opening that stopped fitting while it was signed, seen by %s', async (by) => {
      if (by === 'a 402') activate();
      const { signing, finish } = holdSigning();
      const refused = expectRefused(() => open(SELLER_A));
      await signing;
      await see(by);
      finish();
      await refused;
      expect(manager.getActiveSession(SELLER_A)).toBeNull();
      expect(store.getBuyerPaymentChannels(wallet.address)).toHaveLength(1);
      // Nothing of it stays counted.
      expect(await manager.reserveBudgetLeft()).toBe(100_000n);
      await open(SELLER_A, 100_000n);
    });

    it('does not send an opening that stopped fitting while it was stored', async () => {
      const { storing, finish } = holdStoring();
      const refused = expectRefused(() => open(SELLER_A));
      await storing;
      await see('the finalized block');
      finish();
      await refused;
      expect(manager.getActiveSession(SELLER_A)).toBeNull();
      expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(false);
      // Never sent, it stops counting once its deadline has passed.
      const unsent = store.getBuyerPaymentChannels(wallet.address).find((row) => row.sessionId !== held)!;
      expect(unsent).toMatchObject({ status: CHANNEL_STATUS.GHOST });
      chain.set(unsent.sessionId, NO_CHANNEL);
      blockTime = () => unsent.deadline + 3_601;
      expect(await manager.reserveBudgetLeft()).toBe(100_000n);
    });

    it.each([['signed', 0], ['signed', 1], ['stored', 0], ['stored', 1]] as const)('does not send a top-up that stopped fitting while it was %s, with %i pending before it', async (step, pendingBefore) => {
      startBuyer({ maxTotalBudgetUsdc: 1_000_000n + BigInt(pendingBefore) * STEP });
      const a = await open(SELLER_A);
      if (pendingBefore > 0) await manager.topUpReserve(SELLER_A, mux);
      const ceiling = manager.getReserveCeiling(SELLER_A);
      const held = step === 'signed' ? holdSigning() : holdStoring();
      const refused = expectRefused(() => manager.topUpReserve(SELLER_A, mux));
      await ('signing' in held ? held.signing : held.storing);
      await see('the finalized block');
      held.finish();
      await refused;
      // The channel goes on as it was.
      expect(manager.getActiveSession(SELLER_A)?.sessionId).toBe(a);
      expect(manager.getReserveCeiling(SELLER_A)).toBe(ceiling);
      expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(pendingBefore > 0);
    });

    it.each(['the finalized block', 'a 402'])('stores a deposit seen by %s once the disk works again, also while the chain cannot be read', async (by) => {
      if (by === 'a 402') activate();
      expect(await manager.reserveBudgetLeft()).toBe(700_000n);
      const resume = failUpdates();
      if (by === 'a 402') {
        chain.set(held, { status: OPEN, deposit: HELD });
        deposits = async () => ({ available: 100_000_000n, reserved: HELD });
        await expect(negotiate(SELLER_B, { channelId: held, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0' })).rejects.toThrow('disk full');
      } else {
        await see(by);
      }
      expect(store.getChannel(held)!.highestReserveAmount).not.toBe('900000');
      resume();
      finalized.clear();
      manager.setChannelReader(chainReader(async () => { throw new Error('RPC unavailable'); }));
      await expect(open(SELLER_A)).rejects.toThrow();
      // From now on the RPC is behind.
      manager.close();
      store.close();
      store = new ChannelStore(dir);
      startBuyer(config);
      chain.set(held, { status: OPEN, deposit: STEP });
      await expectRefused(() => open(SELLER_A));
      expect(store.getChannel(held)).toMatchObject({ highestReserveAmount: '900000' });
    });

    /** What a buyer may try next, each refused while its deposits cannot be read. */
    const attempts: Record<string, () => Promise<unknown>> = {
      'an opening': () => open(SELLER_A),
      'a top-up': () => manager.topUpReserve(SELLER_A, mux),
      'a video opening': () => manager.openOneOffChannel(SELLER_A, 'r', videoPlan(), mux),
      'a 402 for a video': () => negotiate(SELLER_A, { code: 'one_off_channel_required', oneOffPlan: videoPlan() }),
      'an opening for a seller whose address is unknown': () => {
        Object.assign(manager, { _sellerAddressResolver: { resolveSellerAddress: async () => { throw new Error('RPC unavailable'); } } });
        return open(SELLER_A);
      },
      'a replay of an opening': () => manager.resendReserveAuth(SELLER_A, mux),
      'a pending top-up': () => {
        const negotiator = startNegotiator();
        vi.spyOn(negotiator as never, '_getOnChainSessionState').mockResolvedValue(null as never);
        return negotiator.recoverPendingReserveBeforeRequest({ peerId: SELLER_A } as never, conn);
      },
      'a check of the channels': () => startNegotiator().reconcileChannelsWithChain(),
    };
    function videoPlan(): ReturnType<typeof computeOneOffChannelPlan> {
      manager.trackRequestBilling('r', {
        context: { sellerPeerId: SELLER_A, service: 'video-model', provider: 'venice', serviceApiProtocol: 'venice-video', unitLimits: { video_generations: 1 } },
        requestFacts: { kind: 'video', video: { protocol: 'venice-video', action: 'create', duration: 5 } },
        unitModel: { version: 1, components: [{ unit: 'video_generations', priceUsd: 0.3 }] },
        estimatedCostUsdc: STEP,
      } as never);
      return computeOneOffChannelPlan(STEP, 1_000_000n, 6_500n);
    }

    it.each(['the finalized block', 'a 402'].flatMap((by) => Object.keys(attempts).flatMap((attempt) => (
      ['deposits', 'deposits and channels'].map((unreadable) => [by, attempt, unreadable] as const)
    ))))('stores a deposit seen by %s once the disk works again, at %s while the %s cannot be read', async (by, attempt, unreadable) => {
      if (by === 'a 402') activate();
      if (attempt.endsWith('top-up') || attempt.startsWith('a replay')) chain.set(await open(SELLER_A), { status: OPEN, deposit: STEP });
      if (attempt === 'a pending top-up') await manager.topUpReserve(SELLER_A, mux);
      await manager.reserveBudgetLeft();
      const resume = failUpdates();
      await see(by).catch(() => {});
      resume();
      finalized.clear();
      chain.set(held, { status: OPEN, deposit: STEP });
      if (unreadable === 'deposits and channels') beforeRead = () => { throw new Error('RPC unavailable'); };
      deposits = async () => { throw new Error('RPC unavailable'); };
      const before = sent.length;
      await attempts[attempt]!().catch(() => {});
      expect(sent).toHaveLength(before);
      // A restart, with the RPC behind.
      manager.close();
      store.close();
      store = new ChannelStore(dir);
      beforeRead = () => {};
      deposits = async () => ({ available: 100_000_000n, reserved: 0n });
      startBuyer(config);
      await expectRefused(() => open(toPeerId('cc'.repeat(20))));
      expect(store.getChannel(held)).toMatchObject({ highestReserveAmount: '900000' });
    });

    it.each(['a top-up', 'a top-up with one pending before it', 'a replay of the opening'])('goes on after a crash at any write of %s that is refused', async (kind) => {
      const pendingBefore = kind.includes('pending');
      const larger = { maxTotalBudgetUsdc: 1_000_000n + (pendingBefore ? STEP : 0n) };
      startBuyer(larger);
      const a = await open(SELLER_A);
      chain.set(a, { status: OPEN, deposit: STEP });
      if (pendingBefore) await manager.topUpReserve(SELLER_A, mux);
      const { reserveMaxAmount, latestReserveAuthSig, reserveAuthPending, confirmedReserveAmount } = store.getChannel(a)!;
      const copies = copyAfterEachWrite();
      const { storing, finish } = holdStoring();
      const refused = expectRefused(() => (kind.startsWith('a replay') ? manager.resendReserveAuth(SELLER_A, mux) : manager.topUpReserve(SELLER_A, mux)));
      await storing;
      const deposit = kind.startsWith('a replay') ? HELD : 2n * STEP;
      chain.set(held, { status: OPEN, deposit });
      await manager.reserveBudgetLeft();
      finish();
      await refused;
      deposits = async () => ({ available: 100_000_000n, reserved: STEP });
      // The write of the deposit on the other channel, and those of the reserve.
      expect(copies.length).toBeGreaterThan(1);
      for (const copy of copies) {
        restartOn(copy, larger);
        const negotiator = startNegotiator();
        vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
        const before = sent.length;
        expect(await negotiate(SELLER_A, { channelId: a, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0' }, negotiator)).toMatchObject({ action: 'retry' });
        expect(sent.slice(before).filter((auth) => auth.reserveMaxAmount)).toMatchObject(pendingBefore ? [{ reserveMaxAmount, spendingAuthSig: latestReserveAuthSig }] : []);
        // It is back at the reserve before the refused one.
        expect(store.getChannel(a)).toMatchObject({ reserveMaxAmount, latestReserveAuthSig, reserveAuthPending, confirmedReserveAmount });
        expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(pendingBefore);
        expect(manager.isAuthorized(SELLER_A)).toBe(true);
      }
    });

    it('goes back to the earlier reserve also when the process ended again while the top-up was replayed', async () => {
      startBuyer(config);
      const a = await open(SELLER_A);
      let copies = copyAfterEachWrite();
      await manager.topUpReserve(SELLER_A, mux);
      restartOn(copies[0]!, config);
      copies = copyAfterEachWrite();
      await manager.resendPendingReserveAuth(SELLER_A, mux);
      restartOn(copies[0]!, config);
      chain.set(held, { status: OPEN, deposit: 2n * STEP });
      const before = sent.length;
      await manager.resendPendingReserveAuth(SELLER_A, mux);
      expect(sent).toHaveLength(before);
      expect(store.getChannel(a)).toMatchObject({ reserveMaxAmount: STEP.toString(), reserveAuthPending: false });
      expect(manager.getReserveCeiling(SELLER_A)).toBe(STEP);
    });

    it('keeps a top-up pending that was sent for sure, when its replay no longer fits after a restart', async () => {
      startBuyer(config);
      const a = await open(SELLER_A);
      await manager.topUpReserve(SELLER_A, mux);
      startBuyer(config);
      chain.set(held, { status: OPEN, deposit: 2n * STEP });
      await expectRefused(() => manager.resendPendingReserveAuth(SELLER_A, mux));
      expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(true);
      expect(store.getChannel(a)).toMatchObject({ reserveMaxAmount: (2n * STEP).toString(), reserveAuthPending: true });
    });

    it.each([0, 1])('goes on after a restart when a top-up was refused while it was stored, with %i pending before it', async (pendingBefore) => {
      const larger = { maxTotalBudgetUsdc: 1_000_000n + BigInt(pendingBefore) * STEP };
      startBuyer(larger);
      const a = await open(SELLER_A);
      chain.set(a, { status: OPEN, deposit: STEP });
      if (pendingBefore > 0) await manager.topUpReserve(SELLER_A, mux);
      const before = store.getChannel(a)!;
      const { storing, finish } = holdStoring();
      const refused = expectRefused(() => manager.topUpReserve(SELLER_A, mux));
      await storing;
      chain.set(held, { status: OPEN, deposit: 2n * STEP });
      await manager.reserveBudgetLeft();
      finish();
      await refused;
      const { reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount } = before;
      expect(store.getChannel(a)).toMatchObject({ reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount });
      // Never sent, it does not count either, also after a restart.
      const { highestReserveAmount, deadline } = before;
      expect(store.getChannel(a)).toMatchObject({ highestReserveAmount, deadline });
      expect(await manager.reserveBudgetLeft(a)).toBe(larger.maxTotalBudgetUsdc - 2n * STEP);
      const left = larger.maxTotalBudgetUsdc - 2n * STEP - BigInt(reserveMaxAmount!);
      expect(await manager.reserveBudgetLeft()).toBe(left);
      startBuyer(larger);
      expect(await manager.reserveBudgetLeft()).toBe(left);
      expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(pendingBefore > 0);
      deposits = async () => ({ available: 100_000_000n, reserved: STEP });
      const negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      expect(await negotiate(SELLER_A, { channelId: a, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0' }, negotiator)).toMatchObject({ action: 'retry' });
      expect(store.getChannel(a)).toMatchObject({ authMax: '10000' });
    });

    it('keeps the seller\'s confirmation when a replay of the opening is refused while it is stored', async () => {
      const a = await open(SELLER_A);
      const { storing, finish } = holdStoring();
      const refused = expectRefused(() => manager.resendReserveAuth(SELLER_A, mux));
      await storing;
      await see('the finalized block');
      finish();
      await refused;
      expect(manager.isAuthorized(SELLER_A)).toBe(true);
      const confirmed = { reserveAuthPending: false, confirmedReserveAmount: STEP.toString() };
      expect(store.getChannel(a)).toMatchObject(confirmed);
      startBuyer(config);
      expect(manager.isAuthorized(SELLER_A)).toBe(true);
    });

    it.each(['signed', 'stored', 'not stored'])('keeps no prices of an opening that was refused or failed: %s', async (step) => {
      const attempt = (): Promise<string> => manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP, { inputUsdPerMillion: 10, outputUsdPerMillion: 20 });
      if (step === 'not stored') {
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); });
        await expect(attempt()).rejects.toThrow('disk full');
      } else {
        const paused = step === 'signed' ? holdSigning() : holdStoring();
        const refused = expectRefused(attempt);
        await ('signing' in paused ? paused.signing : paused.storing);
        await see('the finalized block');
        paused.finish();
        await refused;
      }
      expect(manager.getSessionPricing(SELLER_A)).toBeNull();
    });

  });

  function negotiate(seller: string = SELLER_B, asked: object = {}, negotiator = startNegotiator()): Promise<{ action: string }> {
    return negotiator.handle402(
      {
        requestId: 'r', statusCode: 402, headers: {},
        body: new TextEncoder().encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000', ...asked })),
      } as never,
      { peerId: seller, lastSeen: 0, providers: ['openai'] } as never,
      conn,
      { requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array() },
    );
  }

  describe('with a channel at a limit of the budget when its seller asks for more', () => {
    const limits: Record<string, { cap: bigint; signed: bigint; code?: string; prepare?: (channelId: string) => Promise<void> | void }> = {
      'a channel from before the cap': {
        cap: 100n * CAP, signed: STEP, prepare: (id) => store.upsertChannel({ ...store.getChannel(id)!, highestReserveAmount: undefined }),
      },
      'no room for a top-up': { cap: CAP, signed: STEP },
      'the rest spent on another channel': {
        cap: CAP, signed: 200_000n, prepare: async () => { await prompt(SELLER_A, await open(SELLER_A), STEP); },
      },
      'deposits that cannot be read': {
        cap: 2n * STEP, signed: STEP, code: 'chain-rpc-unavailable', prepare: () => { deposits = async () => { throw new Error('RPC unavailable'); }; },
      },
    };

    it.each(Object.keys(limits))('keeps it open, to be paid on and closed: %s', async (limit) => {
      const { cap, signed, code, prepare } = limits[limit]!;
      startBuyer({ maxTotalBudgetUsdc: undefined });
      const channelId = await open(SELLER_B);
      chain.set(channelId, { status: OPEN, deposit: STEP });
      await prepare?.(channelId);
      const restart = (): BuyerPaymentNegotiator => {
        startBuyer({ maxTotalBudgetUsdc: cap });
        const negotiator = startNegotiator();
        vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue({
          ...mux,
          sendCloseChannelRequest: (request: { channelId: string; cumulativeAmount: string }) => {
            const waiting = (negotiator as unknown as { _pendingCloseRequests: Map<string, { timer: NodeJS.Timeout; resolve: (answer: object) => void }> })._pendingCloseRequests;
            const { timer, resolve } = waiting.get(SELLER_B)!;
            clearTimeout(timer);
            waiting.delete(SELLER_B);
            resolve({ channelId: request.channelId, status: 'closed', finalAmount: request.cumulativeAmount });
          },
        } as unknown as PaymentMux);
        return negotiator;
      };
      let negotiator = restart();
      const ask = (): Promise<unknown> => negotiate(SELLER_B, { channelId, requiredCumulativeAmount: '310000', currentAcceptedCumulative: '0' }, negotiator);

      // What is left is still paid. Only then there is nothing more to sign.
      expect(await ask()).toMatchObject({ action: 'retry' });
      expect(sent.at(-1)).toMatchObject({ channelId, cumulativeAmount: signed.toString() });
      await expectRefused(ask, code);
      await expectRefused(ask, code);
      negotiator = restart();
      await expectRefused(ask, code);
      expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.ACTIVE });
      expect(manager.getActiveSession(SELLER_B)?.sessionId).toBe(channelId);

      expect(await negotiator.requestChannelClose(SELLER_B, conn)).toMatchObject({ channelId, status: 'closed', finalAmount: signed.toString() });
      expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.SETTLED });
    });

    it('fails a catch-up only when it signed nothing', async () => {
      const channelId = await open(SELLER_B);
      const catchUp = (): Promise<string> => manager.extendCurrentSpendingAuth(SELLER_B, 10_000n, mux, 310_000n);
      expect(await catchUp()).toBe(channelId);
      expect(sent.at(-1)).toMatchObject({ cumulativeAmount: '300000' });
      await expectRefused(catchUp);
    });

    it('goes on with what another request topped up meanwhile', async () => {
      startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
      const channelId = await open(SELLER_B);
      chain.set(channelId, { status: OPEN, deposit: STEP });
      const topUp = manager.topUpReserve.bind(manager);
      // The prompt's own top-up comes to nothing. At the 402, another request's is sent first, and then this one is refused.
      vi.spyOn(manager, 'topUpReserve').mockResolvedValueOnce(undefined).mockImplementationOnce(async (...args) => {
        await topUp(...args);
        await topUp(...args);
      });
      await prompt(SELLER_B, channelId, STEP);
      const negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      expect(await negotiate(SELLER_B, { channelId, requiredCumulativeAmount: '310000', currentAcceptedCumulative: '0' }, negotiator)).toMatchObject({ action: 'retry' });
      expect(sent.at(-1)).toMatchObject({ channelId, cumulativeAmount: '310000' });
    });

    it('still replaces one that is stuck for another reason', async () => {
      startBuyer({ maxTotalBudgetUsdc: 3n * STEP, maxPerRequestUsdc: 10_000n });
      const channelId = await open(SELLER_B);
      chain.set(channelId, { status: OPEN, deposit: STEP });
      await prompt(SELLER_B, channelId, 10_000n);
      const negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      expect(await negotiate(SELLER_B, { channelId, requiredCumulativeAmount: '20000', currentAcceptedCumulative: '0' }, negotiator)).toMatchObject({ action: 'retry' });
      expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.GHOST });
      expect(manager.getActiveSession(SELLER_B)?.sessionId).not.toBe(channelId);
    });
  });

  it.each([['replaces it by a smaller one', CAP], ['opens no other', STEP]])('gives up a channel its seller reports as full and closes itself, and %s with a cap of %s', async (_what, maxTotalBudgetUsdc) => {
    startBuyer({ maxTotalBudgetUsdc });
    const channelId = await open(SELLER_B);
    chain.set(channelId, { status: OPEN, deposit: STEP });
    await prompt(SELLER_B, channelId, STEP);
    const negotiator = startNegotiator();
    vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
    const full = { channelId, requiredCumulativeAmount: '300000', currentSpent: '300000', currentAcceptedCumulative: '300000', reserveMaxAmount: '300000', code: 'channel_exhausted' };
    if (maxTotalBudgetUsdc === STEP) await expectRefused(() => negotiate(SELLER_B, full, negotiator));
    else {
      expect(await negotiate(SELLER_B, full, negotiator)).toMatchObject({ action: 'retry' });
      expect(sent.at(-1)).toMatchObject({ reserveMaxAmount: (CAP - STEP).toString() });
      expect(sent.at(-1)!.channelId).not.toBe(channelId);
    }
    expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.GHOST });
  });

  it('still pays within the deposit when a top-up that has not landed no longer fits after a restart', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    const channelId = await open(SELLER_B);
    chain.set(channelId, { status: OPEN, deposit: STEP });
    await prompt(SELLER_B, channelId, 100_000n);
    await manager.topUpReserve(SELLER_B, mux);
    startBuyer();
    const negotiator = startNegotiator();
    vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
    sent.length = 0;
    const ask = (amount: string): Promise<unknown> => negotiate(SELLER_B, { channelId, requiredCumulativeAmount: amount, currentAcceptedCumulative: '0' }, negotiator);
    expect(await ask('250000')).toMatchObject({ action: 'retry' });
    // A seller that lost the channel names no amount: it gets the same authorization again.
    expect(await negotiate(SELLER_B, {}, negotiator)).toMatchObject({ action: 'retry' });
    expect(sent.length).toBeGreaterThan(1);
    expect(new Set(sent.map((auth) => [auth.channelId, auth.cumulativeAmount, auth.reserveMaxAmount].join()))).toEqual(new Set([`${channelId},250000,`]));
    // The top-up can still land, so it still counts, and more than the deposit still needs it.
    expect(await manager.reserveBudgetLeft()).toBe(0n);
    await expectRefused(() => ask('310000'));
    expect(manager.hasPendingReserveAuth(SELLER_B)).toBe(true);
    expect(manager.getActiveSession(SELLER_B)?.sessionId).toBe(channelId);
  });

  it('keeps a channel whose top-up no longer fits when the per-request window is used up', async () => {
    const window = 50_000n;
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP, maxPerRequestUsdc: window });
    const channelId = await open(SELLER_B);
    chain.set(channelId, { status: OPEN, deposit: STEP });
    await prompt(SELLER_B, channelId, window);
    await manager.topUpReserve(SELLER_B, mux);
    startBuyer({ maxTotalBudgetUsdc: 500_000n, maxPerRequestUsdc: window });
    const negotiator = startNegotiator();
    vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
    const ask = (amount: string): Promise<unknown> => negotiate(SELLER_B, { channelId, requiredCumulativeAmount: amount, currentAcceptedCumulative: '0' }, negotiator);
    expect(await ask('200000')).toMatchObject({ action: 'retry' });
    expect(sent.at(-1)).toMatchObject({ channelId, cumulativeAmount: '100000' });
    // Within the deposit too, but nothing more may be signed until the seller accepts some of it.
    await expectRefused(() => ask('210000'));
    expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.ACTIVE });
    expect(manager.getActiveSession(SELLER_B)?.sessionId).toBe(channelId);
  });

  it.each(['with', 'without'].flatMap((cap) => [
    [cap, 'sends a top-up again that was reorganized away after a check of the channels saw it', true],
    [cap, 'confirms a top-up that a check of the channels saw and an RPC behind it does not show', false],
  ] as const))('%s the cap, %s', async (cap, _what, again) => {
    startBuyer({ maxTotalBudgetUsdc: cap === 'with' ? 3n * STEP : undefined });
    const channelId = await open(SELLER_B);
    await manager.topUpReserve(SELLER_B, mux);
    const negotiator = startNegotiator();
    vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
    const ask = (): Promise<unknown> => negotiate(SELLER_B, { channelId, requiredCumulativeAmount: '250000', currentAcceptedCumulative: '0' }, negotiator);
    const shows = (deposit: bigint): void => { chain.set(channelId, { buyer: wallet.address, status: OPEN, deposit }); };
    shows(2n * STEP);
    await negotiator.reconcileChannelsWithChain();
    expect(manager.hasPendingReserveAuth(SELLER_B)).toBe(true);

    shows(STEP);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10_000 });
    // The block read last is from after the check, or from before it.
    latestTime = () => Math.floor(Date.now() / 1000) - (again ? 1 : 60);
    sent.length = 0;
    expect(await ask()).toMatchObject({ action: 'retry' });
    expect(sent.filter((auth) => auth.reserveMaxAmount !== undefined).map((auth) => auth.reserveMaxAmount)).toEqual(again ? ['600000'] : []);
    expect(manager.hasPendingReserveAuth(SELLER_B)).toBe(again);
    expect(store.getChannel(channelId)).toMatchObject({ reserveAuthPending: again, confirmedReserveAmount: again ? '300000' : '600000' });
    // It can land again, so it still counts.
    expect(store.getChannel(channelId)).toMatchObject({ highestReserveAmount: '600000' });

    shows(2n * STEP);
    expect(await ask()).toMatchObject({ action: 'retry' });
    expect(manager.hasPendingReserveAuth(SELLER_B)).toBe(false);
    expect(store.getChannel(channelId)).toMatchObject({ reserveAuthPending: false, confirmedReserveAmount: '600000' });
  });

  it.each([
    ['never landed', STEP, 200_000n],
    ['landed', 2n * STEP, 0n],
    ['landed, and more after it', 700_000n, 0n],
    ['landed, and more after it that only an earlier run saw', 700_000n, 0n],
  ])('counts a top-up given up after a crash until it expired for good, and then what the channel holds when it %s', async (what, deposit, left) => {
    startBuyer({ maxTotalBudgetUsdc: 3n * STEP });
    const a = await open(SELLER_A);
    chain.set(a, { status: OPEN, deposit: STEP });
    const copies = copyAfterEachWrite();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    await manager.topUpReserve(SELLER_A, mux);
    const { reserveDeadline } = sent.at(-1)!;
    chain.set(a, { status: OPEN, deposit });
    // It was stored, and nobody knows whether it was sent.
    restartOn(copies[0]!, {});
    if (what.endsWith('earlier run saw')) {
      await manager.reserveBudgetLeft();
      chain.set(a, { status: OPEN, deposit: STEP });
      startBuyer();
    }
    const before = sent.length;
    await manager.resendPendingReserveAuth(SELLER_A, mux);
    expect(sent).toHaveLength(before);
    expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(false);
    expect(store.getChannel(a)).toMatchObject({ reserveMaxAmount: '300000', deadline: reserveDeadline });

    // The hour the buyer waits after the deadline is over with the next second.
    blockTime = () => reserveDeadline! + 3600;
    await expectRefused(() => open(SELLER_B, 1n));
    startBuyer();
    await expectRefused(() => open(SELLER_B, 1n));
    blockTime = () => reserveDeadline! + 3601;
    expect(await manager.reserveBudgetLeft()).toBe(left);
    // What landed stays counted when the RPC is behind after a restart.
    chain.set(a, { status: OPEN, deposit: STEP });
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(left);
    if (left === 0n) return;
    await expectRefused(() => open(SELLER_B, left + 1n));
    await open(SELLER_B, left);
  });

  it('goes on with a request whose channel is topped up on-chain while its 402 is recovered', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    const channelId = await open(SELLER_B);
    chain.set(channelId, { status: OPEN, deposit: STEP });
    const negotiator = startNegotiator();
    vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
    const close = vi.spyOn(negotiator, 'requestChannelClose').mockRejectedValue(new Error('no answer'));
    await manager.topUpReserve(SELLER_B, mux);
    await manager.extendCurrentSpendingAuth(SELLER_B, 10_000n, mux, 400_000n);
    expect(manager.getCumulativeAmount(SELLER_B)).toBe(400_000n);
    deposits = async () => {
      // Another request sees the top-up land.
      if (chain.get(channelId)!.deposit === STEP) {
        chain.set(channelId, { status: OPEN, deposit: 2n * STEP });
        await manager.reconcileReserveAmount(SELLER_B, 2n * STEP);
      }
      return { available: 100_000_000n, reserved: 0n };
    };
    const before = sent.length;
    const asked = { channelId, requiredCumulativeAmount: '350000', currentAcceptedCumulative: '0' };
    expect(await negotiate(SELLER_B, asked, negotiator)).toMatchObject({ action: 'retry' });
    expect(manager.hasPendingReserveAuth(SELLER_B)).toBe(false);
    expect(sent.slice(before).map((auth) => [auth.cumulativeAmount, auth.reserveMaxAmount])).toEqual([['400000', undefined]]);
    expect(close).not.toHaveBeenCalled();
    expect(manager.getActiveSession(SELLER_B)?.sessionId).toBe(channelId);
  });

  describe('with a top-up pending that another request sees land', () => {
    let channelId: string;
    let negotiator: BuyerPaymentNegotiator;
    let close: ReturnType<typeof vi.fn>;
    const available = { available: 100_000_000n, reserved: 2n * STEP };
    const land = (): Promise<void> => {
      chain.set(channelId, { status: OPEN, deposit: 2n * STEP });
      return manager.reconcileReserveAmount(SELLER_B, 2n * STEP);
    };
    /** Runs `action` once, at the next read of the deposits. */
    const atBalanceRead = (action: () => Promise<unknown>): void => {
      deposits = async () => {
        deposits = async () => available;
        await action();
        return available;
      };
    };
    const catchUp = (): Promise<{ action: string }> =>
      negotiate(SELLER_B, { channelId, requiredCumulativeAmount: '350000', currentAcceptedCumulative: '0' }, negotiator);

    beforeEach(async () => {
      startBuyer({ maxTotalBudgetUsdc: 3n * STEP });
      channelId = await open(SELLER_B);
      chain.set(channelId, { status: OPEN, deposit: STEP });
      negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      close = vi.spyOn(negotiator, 'requestChannelClose').mockRejectedValue(new Error('no answer')) as never;
      await manager.topUpReserve(SELLER_B, mux);
      await manager.extendCurrentSpendingAuth(SELLER_B, 10_000n, mux, 400_000n);
      sent.length = 0;
      deposits = async () => available;
    });

    /** The same buyer, started again without the cap. */
    function dropCap(): void {
      startBuyer({ maxTotalBudgetUsdc: undefined });
      negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
      close = vi.spyOn(negotiator, 'requestChannelClose').mockRejectedValue(new Error('no answer')) as never;
    }

    it('does not close it over the old deposit while the new one is still being stored', async () => {
      const { opened: stored, open: finishStoring } = gate();
      const commit = store.commitAuthorization.bind(store);
      let landing: Promise<void> | undefined;
      atBalanceRead(async () => {
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
          await stored;
          commit(...args);
        }) as never);
        landing = land();
        setTimeout(finishStoring, 20);
      });
      expect(await catchUp()).toMatchObject({ action: 'retry' });
      await landing;
      expect(close).not.toHaveBeenCalled();
      expect(sent.map((auth) => [auth.cumulativeAmount, auth.reserveMaxAmount])).toEqual([['400000', undefined]]);
    });

    it('keeps it pending, and does not close it over the old deposit, when the new one cannot be stored', async () => {
      atBalanceRead(async () => {
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); });
        await expect(land()).rejects.toThrow('disk full');
        expect(manager.hasPendingReserveAuth(SELLER_B)).toBe(true);
      });
      expect(await catchUp()).toMatchObject({ action: 'retry' });
      expect(close).not.toHaveBeenCalled();
    });

    /** What the second read of the deposit, before a close, answers: the first one still shows the old deposit. */
    const atSecondRead = (answer: (read: () => Promise<unknown>) => Promise<unknown>): void => {
      const inner = negotiator as unknown as { _getOnChainSessionState: (id: string) => Promise<unknown> };
      const read = inner._getOnChainSessionState.bind(negotiator);
      vi.spyOn(inner, '_getOnChainSessionState').mockImplementationOnce(read).mockImplementationOnce(() => answer(() => read(channelId)));
    };

    it('does not close it over an old second read when another request saw it land meanwhile', async () => {
      atSecondRead(async (read) => {
        const old = await read();
        await land();
        return old;
      });
      expect(await catchUp()).toMatchObject({ action: 'retry' });
      expect(close).not.toHaveBeenCalled();
      expect(manager.hasPendingReserveAuth(SELLER_B)).toBe(false);
    });

    it('keeps it pending when it landed before the second read and was reorganized away', async () => {
      atSecondRead(async (read) => {
        chain.set(channelId, { buyer: wallet.address, status: OPEN, deposit: 2n * STEP });
        await negotiator.reconcileChannelsWithChain();
        chain.set(channelId, { status: OPEN, deposit: STEP });
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10_000 });
        latestTime = () => Math.floor(Date.now() / 1000) - 1;
        return read();
      });
      await catchUp();
      expect(close).toHaveBeenCalledWith(SELLER_B, conn, { maxCumulative: STEP, raiseToDeposit: true });
      expect(manager.hasPendingReserveAuth(SELLER_B)).toBe(true);
      expect(store.getChannel(channelId)).toMatchObject({ reserveAuthPending: true, confirmedReserveAmount: '300000' });
    });

    it('does not close it when the second read does not find it', async () => {
      atSecondRead(async () => {
        chain.set(channelId, { status: OPEN, deposit: 2n * STEP });
        return { exists: false, status: 'missing' };
      });
      expect(await catchUp()).not.toMatchObject({ action: 'retry' });
      expect(close).not.toHaveBeenCalled();
      expect(manager.getActiveSession(SELLER_B)?.sessionId).toBe(channelId);
    });

    it('stores what the second read shows, so that the next 402 does not close it over an old read', async () => {
      atSecondRead((read) => {
        chain.set(channelId, { status: OPEN, deposit: 2n * STEP });
        return read();
      });
      expect(await catchUp()).toMatchObject({ action: 'retry' });
      expect(store.getChannel(channelId)).toMatchObject({ confirmedReserveAmount: '600000', reserveAuthPending: false });
      chain.set(channelId, { status: OPEN, deposit: STEP });
      expect(await catchUp()).toMatchObject({ action: 'retry' });
      expect(close).not.toHaveBeenCalled();
    });

    it.each([['settled', CLOSED, CHANNEL_STATUS.SETTLED], ['timed out', 3, CHANNEL_STATUS.TIMEOUT]])('ends it when the second read shows it %s', async (_name, onChain, stored) => {
      atSecondRead((read) => {
        chain.set(channelId, { status: onChain, deposit: 2n * STEP, settled: 350_000n });
        return read();
      });
      await catchUp();
      expect(store.getChannel(channelId)).toMatchObject({ status: stored, settledAmount: '350000' });
      expect(sent.filter((auth) => auth.channelId === channelId && auth.reserveMaxAmount === undefined)).toEqual([]);
      expect(close).not.toHaveBeenCalled();
    });

    /** The close requests the buyer sends from now on. */
    function closeRequests(): Array<{ cumulativeAmount?: string }> {
      close.mockRestore();
      const requests: Array<{ cumulativeAmount?: string }> = [];
      vi.mocked(negotiator.getOrCreatePaymentMux).mockReturnValue({
        ...mux, sendCloseChannelRequest: (request: object) => { requests.push(request); throw new Error('not connected'); },
      } as unknown as PaymentMux);
      return requests;
    }

    it.each([['directly', STEP, '400000'], ['directly, without the cap', STEP, '400000'], ['directly, with nothing signed', 0n, undefined], ['after a 402', undefined, '400000']])('closes with what was confirmed while the close waited for another signature, %s', async (name, maxCumulative, signed) => {
      if (name.endsWith('without the cap')) dropCap();
      const requests = closeRequests();
      const build = vi.spyOn(manager, 'buildCloseChannelRequest');
      const { signing, finish } = holdSigning();
      const resend = manager.resendCurrentSpendingAuth(SELLER_B, mux);
      await signing;
      const closing = maxCumulative === undefined ? catchUp() : negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative, raiseToDeposit: true }).catch(() => {});
      await vi.waitFor(() => expect(build).toHaveBeenCalledOnce());
      await land();
      finish();
      await Promise.all([resend, closing]);
      expect(requests.map((request) => request.cumulativeAmount)).toEqual([signed]);
    });

    it.each(['with', 'without'])('keeps the deposit a second read showed when it could not be stored, and the next 402 reads an old one, %s the cap', async (cap) => {
      if (cap === 'without') dropCap();
      let resume = (): void => {};
      atSecondRead((read) => {
        chain.set(channelId, { status: OPEN, deposit: 2n * STEP });
        resume = failUpdates();
        return read();
      });
      await expect(catchUp()).rejects.toThrow('disk full');
      resume();
      chain.set(channelId, { status: OPEN, deposit: STEP });
      expect(await catchUp()).toMatchObject({ action: 'retry' });
      expect(close).not.toHaveBeenCalled();
      expect(store.getChannel(channelId)).toMatchObject({ confirmedReserveAmount: '600000', reserveAuthPending: false });
    });

    it.each(['with', 'without'])('closes with a deposit that could not be stored, %s the cap', async (cap) => {
      if (cap === 'without') dropCap();
      const resume = failUpdates();
      await expect(land()).rejects.toThrow('disk full');
      resume();
      const requests = closeRequests();
      await expect(negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative: STEP, raiseToDeposit: true })).rejects.toThrow('not connected');
      expect(requests).toMatchObject([{ cumulativeAmount: '400000' }]);
    });

    it.each(['with', 'without'].flatMap((cap) => ['stored', 'not stored'].map((write) => [cap, write] as const)))('closes with a deposit seen while the close is signed, %s the cap, %s', async (cap, write) => {
      if (cap === 'without') dropCap();
      const requests = closeRequests();
      const { signing, finish } = holdSigning();
      const closing = expect(negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative: STEP, raiseToDeposit: true })).rejects.toThrow('not connected');
      await signing;
      if (write === 'stored') await land();
      else {
        const resume = failUpdates();
        await expect(land()).rejects.toThrow('disk full');
        resume();
      }
      finish();
      await closing;
      expect(requests).toMatchObject([{ cumulativeAmount: '400000' }]);
    });

    it.each(['in the same run', 'after a restart'])('closes with what a newer block shows once the higher deposit was reorganized away, %s', async (when) => {
      await land();
      if (when === 'after a restart') {
        startBuyer({ maxTotalBudgetUsdc: 3n * STEP });
        negotiator = startNegotiator();
        vi.spyOn(negotiator, 'getOrCreatePaymentMux');
        close = vi.spyOn(negotiator, 'requestChannelClose') as never;
      }
      const requests = closeRequests();
      chain.set(channelId, { status: OPEN, deposit: STEP });
      // Ten seconds later, by a block that is a second old.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10_000 });
      latestTime = () => Math.floor(Date.now() / 1000) - 1;
      await catchUp();
      expect(requests).toMatchObject([{ cumulativeAmount: '300000' }]);
      // Its top-up can land again, so the budget keeps counting it.
      expect(await manager.reserveBudgetLeft()).toBe(STEP);

      chain.set(channelId, { status: OPEN, deposit: 2n * STEP });
      expect(await catchUp()).toMatchObject({ action: 'retry' });
      expect(requests).toHaveLength(1);
    });

    it.each([
      ['of less than is signed', 2n * STEP, STEP, '300000', 2],
      ['of less than the one it was capped at', STEP, 200_000n, '200000', 2],
      ['that still covers what is signed', 2n * STEP, 500_000n, '400000', 1],
    ])('closes with the deposit %s that a newer block shows while the close is signed', async (_what, held, now, closedAt, signatures) => {
      if (held > STEP) await land();
      const requests = closeRequests();
      const { signing, finish } = holdSigning();
      const closing = expect(negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative: held, raiseToDeposit: true })).rejects.toThrow('not connected');
      await signing;
      manager.lowerChannelDeposit(store.getChannel(channelId)!, now, Math.floor(Date.now() / 1000) + 2);
      finish();
      await closing;
      expect(requests.map((request) => request.cumulativeAmount)).toEqual([closedAt]);
      expect(wallet.signTypedData).toHaveBeenCalledTimes(signatures);
    });

    it('keeps a limit given to the payment manager when a deposit is seen while the close is signed', async () => {
      const { signing, finish } = holdSigning();
      const request = manager.buildCloseChannelRequest(SELLER_B, { maxCumulative: STEP });
      await signing;
      await land();
      finish();
      expect(await request).toMatchObject({ cumulativeAmount: '300000' });
    });

    it.each(['with', 'without'].flatMap((cap) => ['before', 'while'].map((when) => [cap, when] as const)))('never closes above a limit its caller gives, %s the cap, with a higher deposit seen %s the close is signed', async (cap, when) => {
      if (cap === 'without') dropCap();
      const requests = closeRequests();
      if (when === 'before') await land();
      const { signing, finish } = holdSigning();
      const closing = expect(negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative: STEP })).rejects.toThrow('not connected');
      await signing;
      if (when === 'while') await land();
      finish();
      await closing;
      expect(requests).toMatchObject([{ cumulativeAmount: '300000' }]);
    });

    it('does not answer a close with a strict limit with one under way that may go above it', async () => {
      const requests = closeRequests();
      const { signing, finish } = holdSigning();
      const closing = expect(negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative: STEP, raiseToDeposit: true })).rejects.toThrow('not connected');
      await signing;
      await expect(negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative: STEP })).rejects.toThrow('already in flight');
      finish();
      await closing;
      expect(requests).toHaveLength(1);
    });

    it('closes with a deposit confirmed before a restart', async () => {
      await land();
      startBuyer({ maxTotalBudgetUsdc: 3n * STEP });
      negotiator = startNegotiator();
      vi.spyOn(negotiator, 'getOrCreatePaymentMux');
      const requests = closeRequests();
      await expect(negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative: STEP, raiseToDeposit: true })).rejects.toThrow('not connected');
      expect(requests).toMatchObject([{ cumulativeAmount: '400000' }]);
    });

    it('closes with what was confirmed since the deposit was read', async () => {
      const requests = closeRequests();
      vi.spyOn(negotiator, 'sendPostResponseAuthTo').mockImplementationOnce(land);
      await expect(negotiator.requestChannelClose(SELLER_B, conn, { maxCumulative: STEP, raiseToDeposit: true })).rejects.toThrow('not connected');
      expect(requests).toMatchObject([{ cumulativeAmount: '400000' }]);
    });

    it('does not close it while its deposit cannot be read again', async () => {
      const inner = negotiator as unknown as { _getOnChainSessionState: (id: string) => Promise<unknown> };
      const read = inner._getOnChainSessionState.bind(negotiator);
      vi.spyOn(inner, '_getOnChainSessionState').mockImplementationOnce(read).mockResolvedValue(null);
      expect(await catchUp()).not.toMatchObject({ action: 'retry' });
      expect(close).not.toHaveBeenCalled();
      expect(manager.getActiveSession(SELLER_B)?.sessionId).toBe(channelId);
    });

    it('keeps the new deposit when the opening is sent and acknowledged again', async () => {
      atBalanceRead(async () => {
        await land();
        await manager.resendReserveAuth(SELLER_B, mux);
        expect(store.getChannel(channelId)).toMatchObject({ confirmedReserveAmount: '600000' });
        await manager.handleAuthAck(SELLER_B, { channelId });
      });
      expect(await catchUp()).toMatchObject({ action: 'retry' });
      expect(store.getChannel(channelId)).toMatchObject({ confirmedReserveAmount: '600000', reserveAuthPending: false });
      expect(manager.getReserveCeiling(SELLER_B)).toBe(2n * STEP);
      expect(close).not.toHaveBeenCalled();
    });

    it('does not send it again after a newer one that is still being stored', async () => {
      const { opened: stored, open: finishStoring } = gate();
      const commit = store.commitAuthorization.bind(store);
      let newer: Promise<void> | undefined;
      atBalanceRead(async () => {
        const { opened: storing, open: begin } = gate();
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
          begin();
          await stored;
          commit(...args);
        }) as never);
        newer = manager.topUpReserve(SELLER_B, mux);
        await storing;
        setTimeout(finishStoring, 20);
      });
      expect(await manager.resendPendingReserveAuth(SELLER_B, mux)).toBe(channelId);
      await newer;
      expect(sent.map((auth) => auth.reserveMaxAmount)).toEqual(['900000']);
      expect(store.getChannel(channelId)).toMatchObject({ reserveMaxAmount: '900000' });
    });

    it('does not send it again after a newer one that takes its turn first', async () => {
      const { opened: stored, open: finishStoring } = gate();
      const commit = store.commitAuthorization.bind(store);
      startBuyer({ maxTotalBudgetUsdc: undefined });
      Object.assign(store, { flush: async () => {} });
      vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
        await stored;
        commit(...args);
      }) as never);
      // Without the cap nothing waits before the replay is stored, only its turn.
      const newer = manager.topUpReserve(SELLER_B, mux);
      await settle();
      const replay = manager.resendPendingReserveAuth(SELLER_B, mux);
      await settle();
      finishStoring();
      await Promise.all([newer, replay]);
      expect(sent).toHaveLength(1);
      expect(store.getChannel(channelId)).toMatchObject({ reserveMaxAmount: sent[0]!.reserveMaxAmount, latestReserveAuthSig: sent[0]!.spendingAuthSig });
    });

    it.each(['is stored', 'is being stored'])('is not refused for the budget when its landing %s, with a cap set below it since', async (progress) => {
      startBuyer();
      atBalanceRead(async () => {
        if (progress === 'is stored') return land();
        const commit = store.commitAuthorization.bind(store);
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
          await settle();
          commit(...args);
        }) as never);
        void land();
      });
      expect(await manager.resendPendingReserveAuth(SELLER_B, mux)).toBe(channelId);
      expect(sent).toEqual([]);
    });

    it('goes on with a request when it lands during the wait for the seller\'s new confirmation', async () => {
      const { opened: waiting, open: wait } = gate();
      vi.mocked(manager.isLockConfirmed).mockRestore();
      const confirmed = manager.isLockConfirmed.bind(manager);
      vi.spyOn(manager, 'isLockConfirmed').mockImplementation((seller) => { wait(); return confirmed(seller); });
      const request = negotiate(SELLER_B, {}, negotiator);
      await waiting;
      await land();
      await manager.handleAuthAck(SELLER_B, { channelId });
      await expect(request).resolves.toMatchObject({ action: 'retry' });
      expect(sent.some((auth) => auth.reserveMaxAmount !== undefined)).toBe(false);
    });
  });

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
    const failStore = (): void => { vi.spyOn(store, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); }); };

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

    it('for a top-up whose channel cannot be read once it is signed', async () => {
      startBuyer({ maxTotalBudgetUsdc: 3n * STEP });
      await open(SELLER_A);
      const sign = wallet.signTypedData.bind(wallet);
      vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
        const signature = await sign(...args);
        vi.spyOn(store, 'getActiveChannelByPeerAndBuyer').mockImplementationOnce(() => { throw new Error('disk error'); });
        return signature;
      });
      await expect(manager.topUpReserve(SELLER_A, mux)).rejects.toThrow('disk error');
      expect(await manager.reserveBudgetLeft()).toBe(2n * STEP);
      // Nor does it keep the next buyer of this wallet from starting.
      startBuyer();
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
    vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux);
    // The first opening is held once it has claimed the rest of the cap, until the second 402 is in the negotiation too.
    const { opened: claimed, open: claim } = gate();
    const { opened: joined, open: join } = gate();
    const sign = wallet.signTypedData.bind(wallet);
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      claim();
      await joined;
      return sign(...args);
    });
    const before = sent.length;
    const first = negotiate(SELLER_B, {}, negotiator);
    await claimed;
    const left = vi.spyOn(manager, 'reserveBudgetLeft');
    const inner = negotiator as unknown as { _negotiatePayment: (...args: unknown[]) => Promise<void> };
    const enter = inner._negotiatePayment.bind(inner);
    vi.spyOn(inner, '_negotiatePayment').mockImplementationOnce((...args) => {
      const negotiation = enter(...args);
      join();
      return negotiation;
    });
    const second = negotiate(SELLER_B, {}, negotiator);
    // Refused instead of joining, it never gets there.
    second.catch(join);
    await expect(Promise.all([first, second])).resolves.toMatchObject([{ action: 'retry' }, { action: 'retry' }]);
    expect(await left.mock.results[0]!.value).toBe(0n);
    expect(sent.slice(before).map((auth) => auth.reserveMaxAmount)).toEqual(['200000']);
  });

  it('keeps counting a reserve that landed after its channel is retired and its signature expired', async () => {
    // The seller never acknowledged it.
    const channelId = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(channelId, { status: OPEN, deposit: STEP });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60_000 });
    await expectRefused(() => open(SELLER_B));
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  it.each([2n * STEP, undefined])('keeps counting a top-up the seller holds after the opening is replayed and the buyer restarts, signed with cap %s', async (maxTotalBudgetUsdc) => {
    startBuyer({ maxTotalBudgetUsdc });
    await open(SELLER_A);
    // The seller acknowledged but never called reserve(): the chain holds no deposit.
    manager.setChannelDepositReader(async () => 0n);
    await manager.topUpReserve(SELLER_A, mux);
    await manager.resendReserveAuth(SELLER_A, mux);
    // What is replayed is still the opening.
    expect(manager.getActiveSession(SELLER_A)?.reserveMaxAmount).toBe(STEP.toString());
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    expect(await manager.reserveBudgetLeft()).toBe(0n);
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

    it.each(['signed', 'stored'])('does not send a video\'s opening that stopped fitting while it was %s', async (step) => {
      startBuyer({ maxTotalBudgetUsdc: PRICE + STEP });
      const older = await open(SELLER_A);
      chain.set(older, { status: OPEN, deposit: STEP });
      const held = step === 'signed' ? holdSigning() : holdStoring();
      const refused = expectRefused(() => create('v'));
      await ('signing' in held ? held.signing : held.storing);
      await manager.reconcileReserveAmount(SELLER_A, 2n * STEP);
      held.finish();
      await refused;
      expect(manager.getOneOffChannelForRequest(SELLER_B, 'v')).toBeNull();
      const unsent = store.getBuyerPaymentChannels(wallet.address).filter((row) => row.sessionId !== older);
      expect(unsent.map((row) => row.status)).toEqual(step === 'signed' ? [] : [CHANNEL_STATUS.GHOST]);
    });

    /** The seller delivers the video and asks for its price: what the buyer signs. */
    async function paidFor(requestId: string, channelId: string): Promise<string | undefined> {
      deliver(requestId);
      const before = sent.length;
      await askForPrice(requestId, channelId);
      return sent.slice(before).at(-1)?.cumulativeAmount;
    }

    describe('on a store that shows a write only once it has landed', () => {
      let channelId: string;
      let land: () => void;
      const job = ['venice-video', 'job-v'] as const;
      const row = (): StoredChannel => store.getChannel(channelId)!;
      const CONFIRMED = { reserveAuthPending: false, confirmedReserveAmount: PRICE.toString() };

      // Opened, and not confirmed by the seller yet.
      beforeEach(async () => {
        manager.trackRequestBilling('v', video);
        channelId = await manager.openOneOffChannel(SELLER_B, 'v', plan, mux);
      });

      function restartOnDelayedStore(): void {
        ({ land } = delayWrites());
        startVideoBuyer();
      }

      it('keeps the confirmation of a video channel that is paid meanwhile', async () => {
        manager.trackVideoJob(SELLER_B, ...job, video, 'v');
        restartOnDelayedStore();
        deliver('v');
        const steps = [manager.handleAuthAck(SELLER_B, { channelId }), askForPrice('v', channelId)];
        await settle();
        land();
        await Promise.all(steps);
        expect(row()).toMatchObject({ ...CONFIRMED, authMax: PRICE.toString(), latestSpendingAuthSig: sent.at(-1)!.spendingAuthSig, oneOffVideoJob: null });
      });

      it('keeps a video job that is stored while its channel is confirmed', async () => {
        restartOnDelayedStore();
        manager.trackVideoJob(SELLER_B, ...job, video, 'v');
        const confirmed = manager.handleAuthAck(SELLER_B, { channelId });
        await settle();
        land();
        await confirmed;
        expect(row()).toMatchObject({ ...CONFIRMED, oneOffVideoJob: expect.stringContaining('job-v') });
      });

      it('calls a delivery unsaved until its job is cleared behind the confirmation of its channel', async () => {
        manager.trackVideoJob(SELLER_B, ...job, video, 'v');
        restartOnDelayedStore();
        const confirmed = manager.handleAuthAck(SELLER_B, { channelId });
        expect(manager.recordVideoDelivered(SELLER_B, ...job, 'get-v')).toBe('unsaved');
        expect(manager.videoDeliveryUnsaved(SELLER_B, ...job)).toBe(true);
        land();
        await confirmed;
        await vi.waitFor(() => expect(row()).toMatchObject({ ...CONFIRMED, oneOffVideoJob: null }));
        await settle();
        expect(manager.videoDeliveryUnsaved(SELLER_B, ...job)).toBe(false);
      });
    });

    it('stores no confirmation and no job of a video once closed, while it is still signing', async () => {
      manager.trackRequestBilling('v', video);
      const channelId = await manager.openOneOffChannel(SELLER_B, 'v', plan, mux);
      const before = store.getChannel(channelId);
      const { opened: finished, open: finish } = gate();
      const signing = manager.whileOpen(() => finished);
      manager.close();
      await manager.handleAuthAck(SELLER_B, { channelId });
      await manager.confirmOneOffChannelOnChain(channelId, PRICE);
      manager.trackVideoJob(SELLER_B, 'venice-video', 'job-v', video, 'v');
      expect(store.getChannel(channelId)).toEqual(before);
      finish();
      await signing;
    });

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
    const paymentConfigOf = (settings: object): BuyerPaymentConfig => (
      new AntseedNode({ role: 'buyer', dataDir: dir, payments: { ...payments, ...settings } }) as unknown as { _buyerPaymentConfig(dir: string): BuyerPaymentConfig }
    )._buyerPaymentConfig(dir);
    expect(paymentConfigOf({ maxTotalBudgetUsdc: '500000' }).maxTotalBudgetUsdc).toBe(500_000n);
    expect(paymentConfigOf({})).not.toHaveProperty('maxTotalBudgetUsdc');
  });

  const most = (values: bigint[]): bigint => values.reduce((x, y) => (y > x ? y : x), 0n);
  /** The ReserveAuths in one channel's headers: an opening, a top-up or a replay, and the final one of a batch. */
  const reservesIn = (auths: SpendingAuthPayload[]): Array<{ amount: bigint; deadline: number }> => auths.flatMap((auth) => [
    ...(auth.reserveMaxAmount ? [{ amount: BigInt(auth.reserveMaxAmount), deadline: auth.reserveDeadline! }] : []),
    ...(auth.reserveBatch ? [{ amount: BigInt(auth.reserveBatch.maxAmount), deadline: auth.reserveBatch.deadline }] : []),
  ]);
  /** The SpendingAuths in them. The cumulative beside a ReserveAuth is not signed there. */
  const spendsIn = (auths: SpendingAuthPayload[]): bigint[] => auths.flatMap((auth) => [
    ...(auth.reserveMaxAmount ? [] : [BigInt(auth.cumulativeAmount)]),
    ...(auth.reserveBatch ? [BigInt(auth.reserveBatch.cumulativeAmount)] : []),
  ]);
  /** The most the seller can close a channel at: AntseedChannels rejects a SpendingAuth above the deposit, it does not cut it. Without a valid one it closes at what is settled already. */
  const settledOf = (auths: SpendingAuthPayload[], deposit: bigint): bigint => most(spendsIn(auths).filter((amount) => amount <= deposit));

  /** What topUp() leaves settled, with the best SpendingAuth within the deposit. Null when that is below 85% of the deposit (TOP_UP_SETTLED_THRESHOLD_BPS): the contract refuses it then. */
  const settledByTopUp = (auths: SpendingAuthPayload[], channel: { deposit: bigint; settled: bigint }): bigint | null => {
    const settled = most([channel.settled, settledOf(auths, channel.deposit)]);
    return settled >= (channel.deposit * 8_500n) / 10_000n ? settled : null;
  };

  it('models a top-up as the contract does it', () => {
    const spend = (amount: number): SpendingAuthPayload => ({ cumulativeAmount: `${amount}` }) as SpendingAuthPayload;
    expect(settledByTopUp([], { deposit: 300_000n, settled: 0n })).toBeNull();
    expect(settledByTopUp([spend(254_999), spend(300_001)], { deposit: 300_000n, settled: 0n })).toBeNull();
    expect(settledByTopUp([spend(254_999), spend(255_000)], { deposit: 300_000n, settled: 0n })).toBe(255_000n);
    expect(settledByTopUp([spend(100_000)], { deposit: 300_000n, settled: 260_000n })).toBe(260_000n);
  });

  it('models a close as the contract does it', () => {
    const reserve = { cumulativeAmount: '250', reserveMaxAmount: '300', reserveDeadline: 1 } as SpendingAuthPayload;
    const spend = (amount: number): SpendingAuthPayload => ({ cumulativeAmount: `${amount}` }) as SpendingAuthPayload;
    const batch = { ...reserve, reserveBatch: { cumulativeAmount: '65', maxAmount: '900', deadline: 1 } } as SpendingAuthPayload;
    expect(settledOf([reserve], 300n)).toBe(0n);
    expect(settledOf([batch], 900n)).toBe(65n);
    expect(settledOf([reserve, spend(100), spend(301)], 300n)).toBe(100n);
    expect(settledOf([reserve, spend(301)], 300n)).toBe(0n);
  });

  /**
   * The seller runs reserve() for a channel the chain does not have, or topUp()
   * for an open one once enough is settled, with a ReserveAuth that still holds.
   * The deposit only grows. Neither runs on a closed channel.
   */
  const landReserve = (channelId: string, pick: <T>(items: readonly T[]) => T = (items) => items.at(-1)!): 'reserved' | 'topped up' | 'refused' | null => {
    const now = Math.floor(Date.now() / 1000);
    const { deposit = 0n, settled = 0n, status } = chain.get(channelId) ?? {};
    if (status === CLOSED) return null;
    const auths = sent.filter((auth) => auth.channelId === channelId);
    const usable = reservesIn(auths).filter((auth) => auth.deadline >= now && auth.amount > deposit);
    if (usable.length === 0) return null;
    const settledNow = status === OPEN ? settledByTopUp(auths, { deposit, settled }) : 0n;
    if (settledNow === null) return 'refused';
    chain.set(channelId, { status: OPEN, deposit: pick(usable).amount, settled: settledNow });
    return status === OPEN ? 'topped up' : 'reserved';
  };

  it('models a closed channel as closed for good, also when a top-up was waiting for a signature', async () => {
    startBuyer({ maxTotalBudgetUsdc: 3n * STEP });
    const channelId = await open(SELLER_A);
    expect(landReserve(channelId)).toBe('reserved');
    await manager.topUpReserve(SELLER_A, mux);
    expect(landReserve(channelId)).toBe('refused');
    const { signing, finish } = holdSigning();
    const filling = prompt(SELLER_A, channelId, STEP);
    await signing;
    manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED);
    const closed = { status: CLOSED, deposit: STEP, settled: 10_000n };
    chain.set(channelId, { ...closed });
    finish();
    await filling;
    expect(landReserve(channelId)).toBeNull();
    expect(chain.get(channelId)).toEqual(closed);
  });

  /** More seeds: BUDGET_FUZZ_SEEDS=600, from BUDGET_FUZZ_FROM. */
  it('never has more signed than the cap, whatever happens in which order', async () => {
    const seeds = Number(process.env.BUDGET_FUZZ_SEEDS ?? 40);
    const from = Number(process.env.BUDGET_FUZZ_FROM ?? 1);
    const sellers = ['a1', 'b2', 'c3'].map((byte) => toPeerId(byte.repeat(20)));
    const config = { maxTotalBudgetUsdc: 1_000_000n, maxReserveAmountUsdc: STEP };
    let [signatures, landedAndRetired, closed, toppedUp, topUpsRefused] = [0, 0, 0, 0, 0];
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
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), 'buyer-total-budget-'));
      store = new ChannelStore(dir);
      sent = [];
      chain = new Map();
      beforeRead = async () => { await new Promise<void>((resolve) => { setImmediate(resolve); }); };
      startBuyer(config);

      /** What the sellers hold in signatures, in total: the highest per channel, or what a closed one settled. One that never landed holds only what can still land. */
      const held = (limit: 'reserve' | 'spend'): bigint => {
        const now = Math.floor(Date.now() / 1000);
        const landable = new Set(sent.filter((auth) => Math.max(auth.reserveDeadline ?? 0, auth.reserveBatch?.deadline ?? 0) >= now).map((auth) => auth.channelId));
        return [...new Set(sent.map((auth) => auth.channelId))].reduce((sum, id) => {
          if (chain.get(id)?.status === CLOSED) return sum + chain.get(id)!.settled!;
          if (chain.get(id) === NO_CHANNEL && !landable.has(id)) return sum;
          const auths = sent.filter((auth) => auth.channelId === id);
          return sum + most(limit === 'spend' ? spendsIn(auths) : [chain.get(id)?.deposit ?? 0n, ...reservesIn(auths).map((auth) => auth.amount)]);
        }, 0n);
      };
      const land = (channelId: string): void => {
        const landed = landReserve(channelId, pick);
        toppedUp += landed === 'topped up' ? 1 : 0;
        topUpsRefused += landed === 'refused' ? 1 : 0;
      };
      const opening = new Set<string>();
      const step = async (): Promise<unknown> => {
        const seller = pick(sellers);
        const channelId = manager.getActiveSession(seller)?.sessionId;
        if (!channelId) {
          // One opening per seller at a time, as under the negotiator's lock.
          if (opening.has(seller)) return;
          opening.add(seller);
          return open(seller, amount(STEP)).finally(() => opening.delete(seller));
        }
        switch (pick(['topUp', 'topUp', 'replayOpening', 'replayPending', 'prompt', 'fill', 'land', 'land', 'retire', 'close'] as const)) {
          case 'topUp': return manager.topUpReserve(seller, mux);
          case 'replayOpening': return manager.resendReserveAuth(seller, mux);
          case 'replayPending': return manager.resendPendingReserveAuth(seller, mux);
          case 'prompt': return prompt(seller, channelId, amount(STEP));
          case 'fill':
            // All of the deposit, so that a top-up can land.
            await prompt(seller, channelId, chain.get(channelId)?.deposit ?? amount(STEP));
          // falls through
          case 'land':
            land(channelId);
            return manager.reconcileReserveAmount(seller, chain.get(channelId)?.deposit ?? 0n);
          case 'retire':
            if (random() < 0.5) land(channelId);
            if (!chain.has(channelId)) chain.set(channelId, NO_CHANNEL);
            landedAndRetired += chain.get(channelId)?.status === OPEN ? 1 : 0;
            return manager.retireSession(seller, CHANNEL_STATUS.GHOST);
          case 'close': {
            land(channelId);
            if (chain.get(channelId)?.status !== OPEN) return;
            const deposit = chain.get(channelId)!.deposit!;
            const settled = most([chain.get(channelId)!.settled!, settledOf(sent.filter((auth) => auth.channelId === channelId), deposit)]);
            manager.retireSession(seller, CHANNEL_STATUS.SETTLED);
            chain.set(channelId, { status: CLOSED, deposit, settled });
            closed += 1;
          }
        }
      };
      for (let turn = 0; turn < 30; turn++) {
        // Up to three at once, refusals included: only what was sent matters.
        await Promise.allSettled(Array.from({ length: 1 + Math.floor(random() * 3) }, step));
        expect(held('reserve'), `reserves, seed ${seed}, turn ${turn}`).toBeLessThanOrEqual(config.maxTotalBudgetUsdc);
        expect(held('spend'), `spends, seed ${seed}, turn ${turn}`).toBeLessThanOrEqual(config.maxTotalBudgetUsdc);
        if (random() < 0.2) startBuyer(config);
        // Often within a signature's lifetime, sometimes past it and the hour the buyer waits.
        vi.setSystemTime(Date.now() + Math.floor(random() * (random() < 0.2 ? 6_000_000 : 600_000)));
      }
      signatures += sent.length;
    }
    // Not vacuous.
    expect(signatures).toBeGreaterThan(seeds * 10);
    expect(landedAndRetired).toBeGreaterThan(seeds / 2);
    expect(closed).toBeGreaterThan(seeds / 2);
    expect(toppedUp).toBeGreaterThan(seeds / 20);
    expect(topUpsRefused).toBeGreaterThan(seeds / 20);
  }, 120_000);
});
