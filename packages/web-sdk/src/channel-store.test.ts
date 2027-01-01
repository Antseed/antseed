import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeSpendingAuthMetadata } from '@antseed/protocol/signatures';
import { IDBIndex, indexedDB } from 'fake-indexeddb';
import { Wallet } from 'ethers';
import {
  BuyerPaymentManager,
  CHANNEL_ROLE,
  CHANNEL_STATUS,
  type BuyerPaymentConfig,
  type PaymentMux,
  type StoredChannel,
} from '@antseed/buyer-core';
import { toPeerId } from '@antseed/protocol';
import { IndexedDbChannelStore, MemoryChannelStore } from './channel-store.js';

const databases: string[] = [];

afterEach(async () => {
  for (const name of databases.splice(0)) {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }
});

describe('IndexedDbChannelStore', () => {
  it('finds a channel in any status, however its ID is cased', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const store = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const [upper, lower] = [`0x${'AB'.repeat(32)}`, `0x${'ab'.repeat(32)}`];
    store.upsertChannel({ ...sampleChannel(), sessionId: upper, status: CHANNEL_STATUS.GHOST });
    expect(store.getChannelIgnoringCase(lower)?.sessionId).toBe(upper);
    expect(store.getChannelIgnoringCase(`0x${'cd'.repeat(32)}`)).toBeNull();
    store.upsertChannel({ ...sampleChannel(), sessionId: lower });
    expect(store.getChannelIgnoringCase(lower)?.sessionId).toBe(lower);
    expect(store.getChannelIgnoringCase(upper)?.sessionId).toBe(upper);
    await store.close();
  });

  it('atomically restores authorization and reserve recovery state', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const channel = sampleChannel();

    await first.commitAuthorization(channel, [{
      serviceId: 'test-model',
      cumulativeAmount: 123n,
      cumulativeInputTokens: 10n,
      cumulativeCachedInputTokens: 2n,
      cumulativeOutputTokens: 4n,
      cumulativeRequestCount: 1n,
      cumulativeOutputImages: 2n,
      cumulativeVideoGenerations: 1n,
      cumulativeVideoSeconds: 8n,
      cumulativeInputCharacters: 19n,
    }]);
    await first.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const active = restored.getActiveChannelByPeerAndBuyer(
      channel.peerId,
      CHANNEL_ROLE.BUYER,
      channel.buyerEvmAddr.toLowerCase(),
    );

    expect(active).toMatchObject({
      sessionId: channel.sessionId,
      authMax: '123',
      latestSpendingAuthSig: '0xspending',
      latestMetadata: '0xmetadata',
      reserveSalt: '0xsalt',
      initialReserveAmount: '500000',
      reserveMaxAmount: '1000000',
    });
    const restoredMetadata = restored.getChannelMetadata(channel);
    expect(restoredMetadata.cumulativeOutputImages).toBe(2n);
    expect(restoredMetadata.cumulativeVideoGenerations).toBe(1n);
    expect(restoredMetadata.cumulativeVideoSeconds).toBe(8n);
    expect(restoredMetadata.cumulativeInputCharacters).toBe(19n);
    expect(restoredMetadata.services).toEqual([{
      serviceId: 'test-model',
      cumulativeAmount: 123n,
      cumulativeInputTokens: 10n,
      cumulativeCachedInputTokens: 2n,
      cumulativeOutputTokens: 4n,
      cumulativeRequestCount: 1n,
      cumulativeOutputImages: 2n,
      cumulativeVideoGenerations: 1n,
      cumulativeVideoSeconds: 8n,
      cumulativeInputCharacters: 19n,
    }]);
    await restored.close();
  });

  it('flushes ordinary status updates before closing', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const channel = sampleChannel();
    first.upsertChannel(channel);
    first.updateChannelStatus(channel.sessionId, CHANNEL_STATUS.SETTLED, '123');
    await first.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    expect(restored.getChannel(channel.sessionId)).toMatchObject({
      status: CHANNEL_STATUS.SETTLED,
      settledAmount: '123',
    });
    await restored.close();
  });

  it('reports a queued write failure without waiting for a later flush', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const onWriteError = vi.fn();
    const store = await IndexedDbChannelStore.open({
      databaseName,
      indexedDB,
      onWriteError,
    });
    (store as unknown as { db: IDBDatabase }).db.close();

    store.upsertChannel(sampleChannel());

    await vi.waitFor(() => expect(onWriteError).toHaveBeenCalledOnce());
    expect(onWriteError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    await expect(store.flush()).rejects.toThrow('IndexedDB channel persistence failed');
  });

  it('hydrates reserve replay context before the next manager can sign', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const wallet = Wallet.createRandom();
    const identity = {
      wallet,
      peerId: toPeerId(wallet.address.slice(2).toLowerCase()),
    };
    const sellerPeerId = '44'.repeat(20);
    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const manager = new BuyerPaymentManager(identity, paymentConfig(), first);
    const firstMux = paymentMux();
    await manager.authorizeSpending(sellerPeerId, firstMux, 1_000n);
    await first.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const recoveredManager = new BuyerPaymentManager(identity, paymentConfig(), restored);
    expect(recoveredManager.canReplayReserveAuth(sellerPeerId)).toBe(true);
    // The reserve message was sent but never acknowledged before the simulated
    // crash, so recovery must replay it instead of trusting the signed ceiling.
    expect(recoveredManager.getReserveCeiling(sellerPeerId)).toBe(0n);
    expect(recoveredManager.hasPendingReserveAuth(sellerPeerId)).toBe(true);

    const replayMux = paymentMux();
    await recoveredManager.resendReserveAuth(sellerPeerId, replayMux);
    expect(replayMux.sent).toHaveLength(1);
    expect(replayMux.sent[0]).toMatchObject({
      reserveMaxAmount: '500000',
      reserveSalt: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    });
    await restored.close();
  });

  it('treats an on-chain initial reserve as the lost AuthAck after reload', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const wallet = Wallet.createRandom();
    const identity = { wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) };
    const sellerPeerId = '45'.repeat(20);
    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const manager = new BuyerPaymentManager(identity, paymentConfig(), first);
    await manager.authorizeSpending(sellerPeerId, paymentMux(), 1_000n);
    await first.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const recoveredManager = new BuyerPaymentManager(identity, paymentConfig(), restored);
    expect(recoveredManager.isLockConfirmed(sellerPeerId)).toBe(false);

    await recoveredManager.reconcileReserveAmount(sellerPeerId, 500_000n);

    expect(recoveredManager.hasPendingReserveAuth(sellerPeerId)).toBe(false);
    expect(recoveredManager.isLockConfirmed(sellerPeerId)).toBe(true);
    expect(recoveredManager.getReserveCeiling(sellerPeerId)).toBe(500_000n);
    await restored.close();
  });

  it('atomically recovers the exact top-level metadata counters that were signed', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const wallet = Wallet.createRandom();
    const identity = { wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) };
    const sellerPeerId = '55'.repeat(20);
    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const manager = new BuyerPaymentManager(identity, paymentConfig(), first);
    const mux = paymentMux();
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 1_000n);

    manager.recordDeliveredResponse(sellerPeerId, 'crash-window-request', { costUsdc: 1_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '2000',
      currentAcceptedCumulative: '1000',
      deposit: '500000',
      lastRequestCost: '1000',
      inputTokens: '10',
      outputTokens: '4',
      cachedInputTokens: '0',
      requestId: 'crash-window-request',
    }, mux);
    await first.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const recoveredManager = new BuyerPaymentManager(identity, paymentConfig(), restored);
    expect(recoveredManager.getCumulativeTokens(sellerPeerId)).toEqual({
      inputTokens: 10n,
      outputTokens: 4n,
    });
    const recovered = restored.getChannel(channelId)!;
    expect(decodeSpendingAuthMetadata(recovered.latestMetadata!)).toMatchObject({
      cumulativeInputTokens: 10n,
      cumulativeOutputTokens: 4n,
      cumulativeRequestCount: 1n,
    });
    // The row counts the responses recorded, and this one was not before the crash.
    expect(recovered).toMatchObject({ tokensDelivered: '0', previousConsumption: '0', requestCount: 0 });
    await restored.close();
  });

  it('replays an ambiguously delivered top-up without trusting it after restart', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const wallet = Wallet.createRandom();
    const identity = { wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) };
    const sellerPeerId = '66'.repeat(20);
    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const manager = new BuyerPaymentManager(identity, paymentConfig(), first);
    const initialMux = paymentMux();
    const channelId = await manager.authorizeSpending(sellerPeerId, initialMux, 1_000n);
    await manager.handleAuthAck(sellerPeerId, { channelId });

    const failedMux = paymentMux();
    failedMux.sendSpendingAuth = () => { throw new Error('connection closed'); };
    await expect(manager.topUpReserve(sellerPeerId, failedMux)).rejects.toThrow('connection closed');
    await first.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const recoveredManager = new BuyerPaymentManager(identity, paymentConfig(), restored);
    expect(recoveredManager.getReserveCeiling(sellerPeerId)).toBe(500_000n);
    expect(recoveredManager.hasPendingReserveAuth(sellerPeerId)).toBe(true);
    expect(recoveredManager.isLockConfirmed(sellerPeerId)).toBe(true);

    const replayMux = paymentMux();
    await recoveredManager.resendPendingReserveAuth(sellerPeerId, replayMux);
    expect(replayMux.sent[0]).toMatchObject({ reserveMaxAmount: '1000000' });
    // Top-ups do not get AuthAck from current sellers, so replay must retain
    // the recovered session acknowledgement until the chain confirms it.
    expect(recoveredManager.isLockConfirmed(sellerPeerId)).toBe(true);
    await recoveredManager.reconcileReserveAmount(sellerPeerId, 1_500_000n);
    expect(recoveredManager.hasPendingReserveAuth(sellerPeerId)).toBe(false);
    expect(recoveredManager.getReserveCeiling(sellerPeerId)).toBe(1_500_000n);
    await restored.close();
  });
});

describe('an authorization the store is still writing', () => {
  const sellerPeerId = '77'.repeat(20);
  /** The seller asks for more without naming an answer. */
  const prompt = { requestId: 'prompt', currentAcceptedCumulative: '0', deposit: '500000' };

  /** A channel with 1000 signed and saved, on which the write of the next authorization waits, or fails, as told. */
  async function setup() {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const wallet = Wallet.createRandom();
    const identity = { wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) };
    const store = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const manager = new BuyerPaymentManager(identity, paymentConfig(), store);
    const mux = paymentMux();
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 1_000n);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const bill = (requestId: string, cost: number, required: number): Promise<void> => manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId, requiredCumulativeAmount: String(required), currentAcceptedCumulative: '0', deposit: '500000',
      lastRequestCost: String(cost), inputTokens: '10', outputTokens: '4', cachedInputTokens: '0',
    }, mux);
    manager.recordDeliveredResponse(sellerPeerId, 'paid', { costUsdc: 1_000n });
    await bill('paid', 1_000, 1_000);
    expect(store.getChannel(channelId)?.authMax).toBe('1000');
    mux.sent.splice(0);

    let arrive = (): void => {};
    let release = (): void => {};
    const arrived = new Promise<void>((resolve) => { arrive = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    // Only what comes after the store showed the write is held: its transaction.
    const inner = store as unknown as { enqueue(operation: () => Promise<unknown>, ...rest: unknown[]): void };
    const enqueue = inner.enqueue.bind(store);
    let fails = false;
    vi.spyOn(inner, 'enqueue').mockImplementationOnce((operation, ...rest) => enqueue(async () => {
      arrive();
      await released;
      if (fails) throw new Error('disk full');
      return operation();
    }, ...rest));
    const amounts = (): string[] => mux.sent.map(({ cumulativeAmount }) => cumulativeAmount as string);
    const resend = (): void => manager.resendStoredSpendingAuth(store.getChannel(channelId)!, mux);
    return {
      store, manager, mux, channelId, bill, arrived, release, amounts, resend, identity, databaseName,
      fail: () => { fails = true; release(); },
      refuse: () => manager.recordDeliveredResponse(sellerPeerId, 'wrong size', { costUsdc: 0n, refused: 'all' }),
    };
  }

  it('is never sent when the buyer refuses an answer meanwhile, and the next one signs verified cost', async () => {
    const { store, manager, mux, channelId, bill, arrived, release, amounts, resend, refuse, identity, databaseName } = await setup();
    // The seller's running total holds more than the buyer verified.
    const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
    await arrived;
    refuse();
    resend();
    expect(manager.latestSpendingAuth(sellerPeerId)?.cumulativeAmount).toBe('1000');
    release();
    await write;
    resend();
    expect(manager.latestSpendingAuth(sellerPeerId)?.cumulativeAmount).toBe('1000');
    expect(amounts()).toEqual(['1000', '1000']);
    expect(store.getChannel(channelId)?.authMax).toBe('1000');

    manager.recordDeliveredResponse(sellerPeerId, 'owed', { costUsdc: 300n });
    await bill('owed', 300, 6_300);
    expect(amounts()).toEqual(['1000', '1000', '1300']);
    await store.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const again = new BuyerPaymentManager(identity, paymentConfig(), restored);
    expect(again.latestSpendingAuth(sellerPeerId)?.cumulativeAmount).toBe('1300');
    expect(again.getVerifiedCost(sellerPeerId)).toBe(1_300n);
    await again.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '9000' }, paymentMux());
    expect(again.getCumulativeAmount(sellerPeerId)).toBe(1_300n);
    await restored.close();
  });

  it('is signed again for the cost that is verified when it was past that', async () => {
    const { store, manager, bill, arrived, release, amounts, refuse } = await setup();
    // An agent's own turns, say: the claim is above what the buyer counts, within the window.
    manager.recordDeliveredResponse(sellerPeerId, 'answer', { costUsdc: 400n });
    const write = bill('answer', 5_000, 6_000);
    await arrived;
    refuse();
    release();
    await write;
    const verified = manager.getVerifiedCost(sellerPeerId);
    expect(verified).toBeGreaterThan(1_000n);
    expect(verified).toBeLessThan(6_000n);
    expect(amounts()).toEqual([verified.toString()]);
    await store.close();
  });

  it('is sent once it is saved when nothing was refused, and only the one before it until then', async () => {
    const { store, manager, bill, arrived, release, amounts, resend } = await setup();
    manager.recordDeliveredResponse(sellerPeerId, 'next', { costUsdc: 500n });
    const write = bill('next', 500, 1_500);
    await arrived;
    resend();
    expect(amounts()).toEqual(['1000']);
    release();
    await write;
    resend();
    expect(amounts()).toEqual(['1000', '1500', '1500']);
    await store.close();
  });

  it('is not taken for the latest one when it opens a channel', async () => {
    const { store, manager, mux, channelId, arrived, release, amounts } = await setup();
    const before = store.getChannel(channelId)!;
    const external = { ...before, sessionId: `0x${'99'.repeat(32)}`, authMax: '2000', latestSpendingAuthSig: '0xexternal', createdAt: before.createdAt + 1 };
    const write = manager.commitExternalAuthorization(external);
    await arrived;
    expect(manager.latestSpendingAuth(sellerPeerId)).toBeNull();
    manager.resendStoredSpendingAuth(external, mux);
    expect(amounts()).toEqual([]);
    release();
    await write;
    expect(manager.latestSpendingAuth(sellerPeerId)).toMatchObject({ cumulativeAmount: '2000', signature: '0xexternal' });
    await store.close();
  });

  it('is never sent when it cannot be written, and the store shows what is on disk', async () => {
    const { store, manager, channelId, bill, arrived, fail, amounts, resend, refuse, identity, databaseName } = await setup();
    manager.recordDeliveredResponse(sellerPeerId, 'next', { costUsdc: 500n });
    const write = bill('next', 500, 1_500);
    await arrived;
    refuse();
    fail();
    await expect(write).rejects.toThrow('IndexedDB channel persistence failed');
    await expect(store.flush()).rejects.toThrow('IndexedDB channel persistence failed');
    resend();
    expect(amounts()).toEqual(['1000']);
    expect(manager.latestSpendingAuth(sellerPeerId)?.cumulativeAmount).toBe('1000');
    const shown = store.getChannel(channelId);
    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    expect(shown).toEqual(restored.getChannel(channelId));
    expect(new BuyerPaymentManager(identity, paymentConfig(), restored).getCumulativeAmount(sellerPeerId)).toBe(1_000n);
    await restored.close();
    (store as unknown as { db: IDBDatabase }).db.close();
  });

  it('cannot be read or sent between the end of its write and the decision that withdraws it', async () => {
    const { store, manager, mux, channelId, arrived, release, amounts, resend, refuse } = await setup();
    const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
    await arrived;
    const written = store.flush();
    refuse();
    release();
    await written;
    const read = new Set<string | undefined>();
    for (let turn = 0; turn < 20; turn += 1) {
      read.add(manager.latestSpendingAuth(sellerPeerId)?.cumulativeAmount);
      resend();
      await Promise.resolve();
    }
    await write;
    expect([...read]).toEqual(['1000']);
    expect(new Set(amounts())).toEqual(new Set(['1000']));
    await store.close();
  });

  it('is withdrawn, and not sent, when its channel is given up and replaced during its write', async () => {
    const { store, manager, mux, channelId, arrived, release, amounts, refuse, identity, databaseName } = await setup();
    const channel = store.getChannel(channelId)!;
    const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
    await arrived;
    refuse();
    const resent = manager.resendSpendingAuthOnceStored(channel, mux);
    manager.retireSession(sellerPeerId, CHANNEL_STATUS.GHOST);
    const opened = manager.authorizeSpending(sellerPeerId, paymentMux(), 1_000n);
    release();
    await write.catch(() => undefined);
    await resent;
    const next = await opened;
    expect(amounts()).toEqual([]);
    expect(manager.getActiveSession(sellerPeerId)?.sessionId).toBe(next);
    await store.close();
    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    expect(restored.getChannel(channelId)).toMatchObject({ authMax: '1000', status: CHANNEL_STATUS.GHOST });
    expect(new BuyerPaymentManager(identity, paymentConfig(), restored).getActiveSession(sellerPeerId)?.sessionId).toBe(next);
    await restored.close();
  });

  it.each([
    ['its withdrawal cannot be written', 'withdrawal'],
    ['it cannot be written itself, and the refusal behind it can', 'authorization'],
  ])('is not signed or sent after a restart when %s', async (_name, failing) => {
    const { store, manager, mux, channelId, arrived, release, fail, refuse, identity, databaseName } = await setup();
    const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
    await arrived;
    refuse();
    if (failing === 'authorization') fail();
    else {
      const inner = store as unknown as { enqueue(operation: () => Promise<unknown>, ...rest: unknown[]): void };
      const enqueue = inner.enqueue.bind(store);
      vi.spyOn(inner, 'enqueue').mockImplementationOnce((_operation, ...rest) => enqueue(async () => { throw new Error('disk full'); }, ...rest));
      release();
    }
    await expect(write).rejects.toThrow('IndexedDB channel persistence failed');
    await expect(store.flush()).rejects.toThrow('IndexedDB channel persistence failed');
    (store as unknown as { db: IDBDatabase }).db.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const again = new BuyerPaymentManager(identity, paymentConfig(), restored);
    const after = paymentMux();
    again.resendStoredSpendingAuth(restored.getChannel(channelId)!, after);
    await again.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, after);
    expect(after.sent.map(({ cumulativeAmount }) => cumulativeAmount)).toEqual(['1000']);
    expect(again.latestSpendingAuth(sellerPeerId)?.cumulativeAmount).toBe('1000');
    expect(again.getVerifiedCost(sellerPeerId)).toBe(1_000n);
    await restored.close();
  });

  const totals = (cumulativeAmount: bigint) => [{
    serviceId: `0x${'11'.repeat(32)}`, cumulativeAmount, cumulativeInputTokens: 10n, cumulativeCachedInputTokens: 0n,
    cumulativeOutputTokens: 4n, cumulativeRequestCount: 1n, cumulativeOutputImages: 0n,
    cumulativeVideoGenerations: 0n, cumulativeVideoSeconds: 0n, cumulativeInputCharacters: 0n,
  }];

  /** The browser is gone: nothing that is still to be written gets to the disk. */
  const stop = (store: IndexedDbChannelStore): (() => void) => {
    const { pendingWrites } = store as unknown as { pendingWrites: Map<string, number> };
    vi.spyOn(store as unknown as { enqueue(operation: unknown, sessionId: string): void }, 'enqueue')
      .mockImplementation((_operation, sessionId) => { pendingWrites.set(sessionId, (pendingWrites.get(sessionId) ?? 0) + 1); });
    return () => (store as unknown as { db: IDBDatabase }).db.close();
  };

  /** Opened again, the seller repeats its total: the payment before it is all that is sent, as its answer was refused. */
  const refusedAfterRestart = async ({ identity, databaseName, channelId }: Awaited<ReturnType<typeof setup>>, services: unknown[]) => {
    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const again = new BuyerPaymentManager(identity, paymentConfig(), restored);
    const after = paymentMux();
    again.resendStoredSpendingAuth(restored.getChannel(channelId)!, after);
    await again.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, after);
    expect(after.sent.map(({ cumulativeAmount }) => cumulativeAmount)).toEqual(['1000']);
    expect(again.isChannelDisputed(sellerPeerId)).toBe(true);
    expect(again.getVerifiedCost(sellerPeerId)).toBe(1_000n);
    expect(again.getCumulativeAmount(sellerPeerId)).toBe(1_000n);
    expect(again.latestSpendingAuth(sellerPeerId)?.cumulativeAmount).toBe('1000');
    expect(restored.getChannelMetadata(restored.getChannel(channelId)!).services).toEqual(services);
    await restored.close();
  };

  it('is not signed or sent after the browser stops when it was refused during its write', async () => {
    const started = await setup();
    const { store, manager, mux, channelId, arrived, release, amounts, refuse } = started;
    const { services } = store.getChannelMetadata(store.getChannel(channelId)!);
    const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
    await arrived;
    // Its own write still ends, and nothing behind it: neither the refusal nor what takes it back.
    const gone = stop(store);
    refuse();
    release();
    await write;
    expect(amounts()).toEqual([]);
    gone();
    await refusedAfterRestart(started, services);
  });

  it('is not signed or sent after a restart when it was refused during its write and every write after that failed', async () => {
    const started = await setup();
    const { store, manager, mux, channelId, arrived, release, amounts, refuse } = started;
    const { services } = store.getChannelMetadata(store.getChannel(channelId)!);
    const db = (store as unknown as { db: IDBDatabase }).db;
    const getAllKeys = IDBIndex.prototype.getAllKeys;
    vi.spyOn(IDBIndex.prototype, 'getAllKeys').mockImplementationOnce(function (this: IDBIndex, ...args) {
      const request = getAllKeys.apply(this, args);
      // Its transaction is open, and the last one that gets to the disk.
      request.addEventListener('success', () => { refuse(); db.close(); });
      return request;
    });
    const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
    await arrived;
    release();
    await expect(write).rejects.toThrow('IndexedDB channel persistence failed');
    expect(amounts()).toEqual([]);
    // The store shows what is on disk, the refusal too.
    expect(JSON.parse(store.getChannel(channelId)!.workerCreditDue!)).toMatchObject({ verifiedCost: '1000', refused: true });
    expect(store.getChannel(channelId)?.authMax).toBe('1000');
    await refusedAfterRestart(started, services);
  });

  it.each([
    ['leaves the disk as it was when the browser stops', true],
    ['does not undo the end of its channel, also for what reads show after a later write fails', false],
  ])('%s after its channel ended during its write, with an answer refused', async (_name, stops) => {
    const { store, manager, mux, channelId, arrived, release, amounts, refuse, databaseName } = await setup();
    const before = store.getChannel(channelId)!;
    const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
    await arrived;
    const gone = stops ? stop(store) : () => {};
    refuse();
    manager.retireSession(sellerPeerId, 'ghost');
    release();
    await write;
    expect(amounts()).toEqual([]);
    gone();
    if (!stops) {
      (store as unknown as { db: IDBDatabase }).db.close();
      store.upsertChannel({ ...before, authMax: '7000' });
      await expect(store.flush()).rejects.toThrow('IndexedDB channel persistence failed');
      expect(store.getChannel(channelId)).toMatchObject({ status: 'ghost', authMax: '1000' });
    }
    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    if (stops) expect(restored.getChannel(channelId)).toEqual(before);
    else expect(restored.getChannel(channelId)).toEqual(store.getChannel(channelId));
    await restored.close();
  });

  it('is still the latest one after the browser stops once it was sent', async () => {
    const { store, manager, mux, channelId, bill, arrived, release, amounts, identity, databaseName } = await setup();
    manager.recordDeliveredResponse(sellerPeerId, 'next', { costUsdc: 500n });
    let gone = (): void => {};
    const send = mux.sendSpendingAuth.bind(mux);
    mux.sendSpendingAuth = (payload) => { send(payload); gone = stop(store); };
    const write = bill('next', 500, 1_500);
    await arrived;
    release();
    await write;
    expect(amounts()).toEqual(['1500']);
    gone();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const again = new BuyerPaymentManager(identity, paymentConfig(), restored);
    const after = paymentMux();
    again.resendStoredSpendingAuth(restored.getChannel(channelId)!, after);
    expect(after.sent).toMatchObject([{ cumulativeAmount: '1500', spendingAuthSig: mux.sent[0]!.spendingAuthSig }]);
    await restored.close();
  });

  it('is sent, and kept, when the refusal comes once its write can no longer be stopped', async () => {
    const { store, manager, mux, channelId, arrived, release, amounts, refuse, identity, databaseName } = await setup();
    const db = (store as unknown as { db: IDBDatabase }).db;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce((...args) => {
      const tx = transaction(...args);
      // On disk, and the store does not know yet.
      tx.addEventListener('complete', refuse);
      return tx;
    });
    const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
    await arrived;
    release();
    await write;
    expect(amounts()).toEqual(['6000']);
    await manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '9000' }, mux);
    expect(amounts()).toEqual(['6000']);
    await store.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const again = new BuyerPaymentManager(identity, paymentConfig(), restored);
    expect(again.latestSpendingAuth(sellerPeerId)?.cumulativeAmount).toBe('6000');
    expect(again.isChannelDisputed(sellerPeerId)).toBe(true);
    await restored.close();
  });

  it.each([
    ['leaves the disk as it was when it is not approved', {}],
    ['stores the channel given in its place, and no totals, when it is not approved', { workerCreditDue: 'refused' }],
  ])('%s, also for what reads show after a later write fails', async (_name, instead) => {
    const { store, channelId, arrived, release, databaseName } = await setup();
    const before = store.getChannel(channelId)!;
    const services = totals(1_000n);
    // The first write after the setup is the one that is held.
    const expected = { ...before, ...instead };
    const approve = vi.fn(() => Object.keys(instead).length > 0 && expected);
    store.replaceMetadataServiceTotals(channelId, services);
    const write = store.commitAuthorization({ ...before, authMax: '6000' }, [], approve);
    await arrived;
    expect(approve).not.toHaveBeenCalled();
    release();
    await write;
    expect(approve).toHaveBeenCalledOnce();
    (store as unknown as { db: IDBDatabase }).db.close();
    store.upsertChannel({ ...before, authMax: '7000' });
    await expect(store.flush()).rejects.toThrow('IndexedDB channel persistence failed');
    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    for (const shown of [store, restored]) {
      expect(shown.getChannel(channelId)).toEqual(expected);
      expect(shown.getChannelMetadata(before).services).toEqual(services);
    }
    await restored.close();
  });

  it.each([['what was saved before', {}], ['the channel given in its place', { workerCreditDue: 'refused' }]])(
    'leaves reads with %s, and the totals saved before, when it is not approved',
    async (_name, instead) => {
      const { store, channelId, release, databaseName } = await setup();
      const before = store.getChannel(channelId)!;
      release();
      store.replaceMetadataServiceTotals(channelId, totals(1_000n));
      await store.flush();
      const expected = { ...before, ...instead };
      await store.commitAuthorization({ ...before, authMax: '6000' }, totals(6_000n), () => Object.keys(instead).length > 0 && expected);
      const shows = (shown: IndexedDbChannelStore): void => {
        expect(shown.getChannel(channelId)).toEqual(expected);
        expect(shown.getChannelMetadata(expected).services).toEqual(totals(1_000n));
      };
      shows(store);
      await store.close();
      const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
      shows(restored);
      await restored.close();
    },
  );

  it('leaves reads with the end of its channel, and the totals saved before, when that came during its write', async () => {
    const { store, channelId, arrived, release } = await setup();
    const before = store.getChannel(channelId)!;
    const { services } = store.getChannelMetadata(before);
    const write = store.commitAuthorization({ ...before, authMax: '6000' }, totals(6_000n), () => false);
    await arrived;
    store.upsertChannel({ ...before, status: CHANNEL_STATUS.GHOST });
    // A write still to be made shows at once.
    expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.GHOST, authMax: '1000' });
    release();
    await write;
    await store.flush();
    expect(store.getChannel(channelId)).toEqual({ ...before, status: CHANNEL_STATUS.GHOST });
    expect(store.getChannelMetadata(before).services).toEqual(services);
    await store.close();
  });

  describe('with a store of the caller\'s own', () => {
    /** It takes its time, or fails, as the test says for each durable write. */
    class SlowStore extends MemoryChannelStore {
      onCommit: (channel: StoredChannel, show: () => void) => void | Promise<void> = (_channel, show) => show();
      override commitAuthorization(...args: Parameters<MemoryChannelStore['commitAuthorization']>): Promise<void> {
        return (async () => this.onCommit(args[0], () => super.commitAuthorization(...args)))();
      }
    }

    async function setupSlow() {
      const wallet = Wallet.createRandom();
      const store = new SlowStore();
      const manager = new BuyerPaymentManager({ wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) }, paymentConfig(), store);
      const mux = paymentMux();
      const channelId = await manager.authorizeSpending(sellerPeerId, mux, 1_000n);
      await manager.handleAuthAck(sellerPeerId, { channelId });
      const bill = (requestId: string, cost: number, required: number): Promise<void> => manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId, requiredCumulativeAmount: String(required), currentAcceptedCumulative: '0', deposit: '500000',
        lastRequestCost: String(cost), inputTokens: '10', outputTokens: '4', cachedInputTokens: '0',
      }, mux);
      manager.recordDeliveredResponse(sellerPeerId, 'paid', { costUsdc: 1_000n });
      await bill('paid', 1_000, 1_000);
      mux.sent.splice(0);
      const amounts = (): string[] => mux.sent.map(({ cumulativeAmount }) => cumulativeAmount as string);
      return { store, manager, mux, channelId, bill, amounts };
    }

    it('does not come back with a reserve written after its withdrawal', async () => {
      const { store, manager, mux, channelId, amounts } = await setupSlow();
      let openAuthorization = (): void => {};
      let openReserve = (): void => {};
      let arrive = (): void => {};
      const arrived = new Promise<void>((resolve) => { arrive = resolve; });
      const authorization = new Promise<void>((resolve) => { openAuthorization = resolve; });
      const reserve = new Promise<void>((resolve) => { openReserve = resolve; });
      store.onCommit = async (channel, show) => {
        if (channel.reserveMaxAmount === '1000000' && channel.reserveAuthPending) await reserve;
        show();
        if (channel.authMax !== '6000' || channel.reserveAuthPending) return;
        arrive();
        await authorization;
      };
      const write = manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux);
      await arrived;
      const toppedUp = manager.topUpReserve(sellerPeerId, mux);
      // It gets as far as it can.
      await new Promise((resolve) => setTimeout(resolve, 300));
      manager.recordDeliveredResponse(sellerPeerId, 'wrong size', { costUsdc: 0n, refused: 'all' });
      openAuthorization();
      await write;
      expect(store.getChannel(channelId)?.authMax).toBe('1000');
      openReserve();
      await toppedUp;
      expect(store.getChannel(channelId)).toMatchObject({ authMax: '1000', reserveMaxAmount: '1000000' });
      manager.resendStoredSpendingAuth(store.getChannel(channelId)!, mux);
      expect(new Set(amounts())).toEqual(new Set(['1000']));
    });

    it('does not keep a lower one from being signed when its write failed and the store still shows it', async () => {
      const { store, manager, mux, channelId, bill, amounts } = await setupSlow();
      store.onCommit = (_channel, show) => {
        show();
        throw new Error('disk full');
      };
      await expect(manager.handleNeedAuth(sellerPeerId, { ...prompt, channelId, requiredCumulativeAmount: '6000' }, mux)).rejects.toThrow('disk full');
      expect(manager.getHighestSignedAmount(manager.getActiveSession(sellerPeerId)!)).toBe(1_000n);
      store.onCommit = (_channel, show) => show();
      manager.recordDeliveredResponse(sellerPeerId, 'owed', { costUsdc: 300n });
      await bill('owed', 300, 1_300);
      expect(amounts()).toEqual(['1300']);
      expect(store.getChannel(channelId)?.authMax).toBe('1300');
    });
  });
});

function paymentConfig(): BuyerPaymentConfig {
  return {
    rpcUrl: '',
    depositsContractAddress: `0x${'dd'.repeat(20)}`,
    channelsContractAddress: `0x${'cc'.repeat(20)}`,
    usdcAddress: `0x${'ee'.repeat(20)}`,
    identityRegistryAddress: `0x${'ff'.repeat(20)}`,
    chainId: 31337,
    defaultAuthDurationSecs: 900,
    maxPerRequestUsdc: 100_000n,
    maxReserveAmountUsdc: 500_000n,
    dataDir: '',
  };
}

function paymentMux(): PaymentMux & { sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    sendSpendingAuth: (payload: Record<string, unknown>) => sent.push(payload),
  } as unknown as PaymentMux & { sent: Array<Record<string, unknown>> };
}

function sampleChannel(): StoredChannel {
  const now = Date.now();
  return {
    sessionId: `0x${'11'.repeat(32)}`,
    peerId: '22'.repeat(20),
    role: CHANNEL_ROLE.BUYER,
    sellerEvmAddr: `0x${'22'.repeat(20)}`,
    buyerEvmAddr: `0x${'33'.repeat(20)}`,
    nonce: 0,
    authMax: '123',
    deadline: Math.floor(now / 1000) + 900,
    previousSessionId: `0x${'00'.repeat(32)}`,
    previousConsumption: '4',
    tokensDelivered: '10',
    requestCount: 1,
    reservedAt: now,
    settledAt: null,
    settledAmount: null,
    status: CHANNEL_STATUS.ACTIVE,
    latestBuyerSig: '0xreserve',
    latestSpendingAuthSig: '0xspending',
    latestMetadata: '0xmetadata',
    reserveSalt: '0xsalt',
    initialReserveAmount: '500000',
    reserveMaxAmount: '1000000',
    createdAt: now,
    updatedAt: now,
  };
}
