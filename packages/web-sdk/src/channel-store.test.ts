import { afterEach, describe, expect, it, vi } from 'vitest';
import { indexedDB } from 'fake-indexeddb';
import { Wallet } from 'ethers';
import {
  BuyerPaymentManager,
  BuyerPaymentNegotiator,
  CHANNEL_ROLE,
  CHANNEL_STATUS,
  type BuyerConnection,
  type BuyerPaymentConfig,
  type BuyerPeerView,
  type PaymentMux,
  type StoredChannel,
} from '@antseed/buyer-core';
import { toPeerId } from '@antseed/protocol';
import { decodeSpendingAuthMetadata, getServiceMetadataId, OUTPUT_IMAGE_TOKEN_EQUIVALENT } from '@antseed/protocol/signatures';
import { IndexedDbChannelStore } from './channel-store.js';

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
    expect(restored.getChannel(channelId)).toMatchObject({
      tokensDelivered: '10',
      previousConsumption: '4',
      requestCount: 1,
    });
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

  it('persists deferred per-service attribution across an IndexedDB reload and drains it after top-up', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const wallet = Wallet.createRandom();
    const identity = { wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) };
    const sellerPeerId = '77'.repeat(20);
    const tightConfig: BuyerPaymentConfig = {
      ...paymentConfig(),
      maxPerRequestUsdc: 50_000n,
      maxReserveAmountUsdc: 60_000n,
    };

    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const manager = new BuyerPaymentManager(identity, tightConfig, first);
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 0n, reserved: 60_000n });
    const mux = paymentMux();
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 60_000n, {
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 1,
    });
    await manager.handleAuthAck(sellerPeerId, { channelId });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '60000',
    }, mux);
    manager.trackRequestService('r1', 'browser-model');
    manager.recordDeliveredResponse(sellerPeerId, 'r1', {
      costUsdc: 80_000n,
      service: 'browser-model',
      usage: { inputTokens: 80_000n, cachedInputTokens: 0n, outputTokens: 0n },
    });
    await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 80_000n);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(60_000n);
    expect(first.getChannelMetadata(first.getChannel(channelId)!).services).toEqual([
      expect.objectContaining({ cumulativeAmount: 60_000n, cumulativeRequestCount: 1n }),
    ]);
    await first.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const recoveredManager = new BuyerPaymentManager(identity, tightConfig, restored);
    await recoveredManager.reconcileReserveAmount(sellerPeerId, 120_000n);
    const replayMux = paymentMux();
    await recoveredManager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, replayMux, 80_000n);
    expect(recoveredManager.getCumulativeAmount(sellerPeerId)).toBe(80_000n);
    // Restart restores the verified-cost checkpoint (80,000) with deferred spend, and draining adds only service spend.
    expect(recoveredManager.getVerifiedCost(sellerPeerId)).toBe(80_000n);
    expect(restored.getChannelMetadata(restored.getChannel(channelId)!).services).toEqual([
      expect.objectContaining({ cumulativeAmount: 80_000n, cumulativeRequestCount: 1n }),
    ]);
    expect(restored.getChannel(channelId)!.deferredServiceAttribution ?? null).toBeNull();
    await restored.close();
  });

  it('persists pending usage counters alongside deferred headroom spend across an IndexedDB reload and drains them on close', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const wallet = Wallet.createRandom();
    const identity = { wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) };
    const sellerPeerId = '78'.repeat(20);
    const tightConfig: BuyerPaymentConfig = {
      ...paymentConfig(),
      maxPerRequestUsdc: 60_000n,
      maxReserveAmountUsdc: 60_000n,
    };

    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const manager = new BuyerPaymentManager(identity, tightConfig, first);
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 0n, reserved: 60_000n });
    const mux = paymentMux();
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 60_000n, {
      inputUsdPerMillion: 1,
      outputUsdPerMillion: 1,
    });
    await manager.handleAuthAck(sellerPeerId, { channelId });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '60000',
      currentAcceptedCumulative: '0',
      deposit: '60000',
    }, mux);

    manager.trackRequestService('br-r1', 'browser-tok');
    manager.recordDeliveredResponse(sellerPeerId, 'br-r1', {
      costUsdc: 20_000n,
      service: 'browser-tok',
      usage: { inputTokens: 15_000n, cachedInputTokens: 5_000n, outputTokens: 5_000n },
    });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'br-r1',
      lastRequestCost: '20000',
      inputTokens: '15000',
      cachedInputTokens: '5000',
      freshInputTokens: '10000',
      outputTokens: '5000',
      requiredCumulativeAmount: '20000',
      currentAcceptedCumulative: '60000',
      deposit: '60000',
    }, mux);

    manager.trackRequestService('br-r2', 'browser-unit');
    manager.recordDeliveredResponse(sellerPeerId, 'br-r2', {
      costUsdc: 15_000n,
      service: 'browser-unit',
      usage: {
        inputTokens: 100n,
        cachedInputTokens: 0n,
        outputTokens: 0n,
        unitUsage: { units: { output_images: 1, input_characters: 25 } },
      },
    });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'br-r2',
      lastRequestCost: '15000',
      inputTokens: '15000',
      freshInputTokens: '15000',
      cachedInputTokens: '0',
      outputTokens: '0',
      requiredCumulativeAmount: '35000',
      currentAcceptedCumulative: '60000',
      deposit: '60000',
    }, mux);
    await first.close();

    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    try {
      const recoveredManager = new BuyerPaymentManager(identity, tightConfig, restored);
      const closeReq = await recoveredManager.buildCloseChannelRequest(sellerPeerId);
      expect(closeReq.cumulativeAmount).toBe('60000');
      const decoded = decodeSpendingAuthMetadata(closeReq.metadata!);
      expect(decoded.cumulativeRequestCount).toBe(2n);
      expect(decoded.cumulativeInputTokens).toBe(15_100n);
      expect(decoded.cumulativeOutputTokens).toBe(5_000n + OUTPUT_IMAGE_TOKEN_EQUIVALENT);
      expect(decoded.cumulativeOutputImages).toBe(1n);
      expect(decoded.cumulativeInputCharacters).toBe(25n);
      const byId = new Map(decoded.services.map((entry) => [entry.serviceId, entry]));
      expect(byId.get(getServiceMetadataId('browser-tok'))).toMatchObject({
        cumulativeAmount: 20_000n,
        cumulativeRequestCount: 1n,
        cumulativeInputTokens: 15_000n,
        cumulativeCachedInputTokens: 5_000n,
        cumulativeOutputTokens: 5_000n,
      });
      expect(byId.get(getServiceMetadataId('browser-unit'))).toMatchObject({
        cumulativeAmount: 15_000n,
        cumulativeRequestCount: 1n,
        cumulativeInputTokens: 100n,
        cumulativeOutputTokens: OUTPUT_IMAGE_TOKEN_EQUIVALENT,
        cumulativeOutputImages: 1n,
        cumulativeInputCharacters: 25n,
      });
      expect(restored.getChannel(channelId)!.deferredServiceAttribution ?? null).toBeNull();
    } finally {
      await restored.close();
    }
  });

  it('persists the superseded-channel link across an IndexedDB reload, re-verifies on-chain before crediting, and clears it on replacement', async () => {
    const databaseName = `antseed-test-${crypto.randomUUID()}`;
    databases.push(databaseName);
    const wallet = Wallet.createRandom();
    const identity = { wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) };
    const sellerPeerId = toPeerId('88'.repeat(20));

    const first = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const oldChannel: StoredChannel = {
      ...sampleChannel(),
      sessionId: `0x${'ab'.repeat(32)}`,
      peerId: sellerPeerId,
      sellerEvmAddr: `0x${'88'.repeat(20)}`,
      buyerEvmAddr: wallet.address,
      authMax: '100002',
      latestMetadata: '0x',
      reserveMaxAmount: '1000000',
      confirmedReserveAmount: '1000000',
      reserveAuthPending: false,
      deferredServiceAttribution: JSON.stringify({
        cumulative: '100002',
        verifiedCost: '100002',
        priceMismatchExcess: '99998',
        entries: [],
      }),
      supersededCommittedFloor: '100002',
    };
    first.upsertChannel(oldChannel);
    await first.flush();
    first.updateChannelStatus(oldChannel.sessionId, CHANNEL_STATUS.GHOST);
    await first.close();

    let onChainStatus = 1; // ACTIVE
    const channelsClient = {
      getSession: vi.fn(async () => ({
        buyer: wallet.address,
        seller: oldChannel.sellerEvmAddr,
        deposit: 1_000_000n,
        settled: 100_002n,
        metadataHash: `0x${'00'.repeat(32)}`,
        deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: onChainStatus,
      })),
    };
    const depositsClient = {
      getBuyerBalance: vi.fn(async () => ({ available: 0n, reserved: 1_000_000n, lastActivityAt: 0n })),
    };
    const peer: BuyerPeerView = {
      peerId: sellerPeerId,
      defaultInputUsdPerMillion: 1,
      defaultOutputUsdPerMillion: 1,
    };
    const conn: BuyerConnection = { send: vi.fn(), state: 'open' as BuyerConnection['state'] };
    const req = {
      requestId: 'idb-superseded-1',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array(),
    };
    const resp402 = {
      requestId: 'idb-superseded-1',
      statusCode: 402,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({
        error: 'payment_required',
        channelId: oldChannel.sessionId,
        minBudgetPerRequest: '10000',
        suggestedAmount: '500000',
        requiredCumulativeAmount: '200000',
      })),
    };

    // Reload IndexedDB into a fresh store, manager, and negotiator.
    const restored = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    let negotiator: BuyerPaymentNegotiator | null = null;
    try {
      expect(restored.getChannel(oldChannel.sessionId)).toMatchObject({
        status: CHANNEL_STATUS.GHOST,
        supersededCommittedFloor: '100002',
      });
      expect(restored.getAllChannelsByBuyer(CHANNEL_ROLE.BUYER, wallet.address)).toEqual([
        expect.objectContaining({
          sessionId: oldChannel.sessionId,
          status: CHANNEL_STATUS.GHOST,
          supersededCommittedFloor: '100002',
        }),
      ]);

      // Startup hydration repairs a ghosted row without a reserved replacement back to ACTIVE
      // and clears the stale supersededCommittedFloor checkpoint.
      const recoveredManager = new BuyerPaymentManager(identity, paymentConfig(), restored);
      expect(restored.getChannel(oldChannel.sessionId)).toMatchObject({
        status: CHANNEL_STATUS.ACTIVE,
        supersededCommittedFloor: null,
      });
      negotiator = new BuyerPaymentNegotiator(
        identity,
        recoveredManager,
        depositsClient as never,
        channelsClient as never,
        restored,
        {},
        { emit: vi.fn() },
      );

      const origAuth = recoveredManager.authorizeSpending.bind(recoveredManager);
      const authSpy = vi.spyOn(recoveredManager, 'authorizeSpending').mockImplementation(async (...args) => {
        const replacementId = await origAuth(...args);
        await recoveredManager.handleAuthAck(args[0], { channelId: replacementId });
        return replacementId;
      });

      // Available deposits are 0, so handle402 succeeds by re-reading on-chain ACTIVE status
      // on the repaired row, crediting its releasable reserve, opening the replacement, and
      // marking the old channel GHOST only after replacement succeeds.
      const decision = await negotiator.handle402(resp402, peer, conn, req);
      expect(decision).toEqual({ action: 'retry' });
      expect(channelsClient.getSession).toHaveBeenCalledWith(oldChannel.sessionId);
      expect(authSpy).toHaveBeenCalledTimes(1);
      await restored.flush();
      expect(restored.getChannel(oldChannel.sessionId)?.status).toBe(CHANNEL_STATUS.GHOST);
      expect(restored.getChannel(oldChannel.sessionId)?.supersededCommittedFloor ?? null).toBeNull();
    } finally {
      negotiator?.cleanup();
      await restored.close();
    }

    // Reopen once more to verify the cleared superseded link persisted in IndexedDB.
    const afterClear = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    expect(afterClear.getChannel(oldChannel.sessionId)?.supersededCommittedFloor ?? null).toBeNull();

    // Also verify clearing when the chain shows a persisted superseded channel is already closed.
    const closedChannel: StoredChannel = {
      ...oldChannel,
      sessionId: `0x${'ef'.repeat(32)}`,
      createdAt: oldChannel.createdAt + 1_000,
      updatedAt: oldChannel.updatedAt + 1_000,
      status: CHANNEL_STATUS.GHOST,
      supersededCommittedFloor: '100002',
    };
    afterClear.upsertChannel(closedChannel);
    await afterClear.close();

    onChainStatus = 2; // SETTLED on-chain
    const reloadedClosed = await IndexedDbChannelStore.open({ databaseName, indexedDB });
    const managerClosed = new BuyerPaymentManager(identity, paymentConfig(), reloadedClosed);
    const negotiatorClosed = new BuyerPaymentNegotiator(
      identity,
      managerClosed,
      depositsClient as never,
      channelsClient as never,
      reloadedClosed,
      {},
      { emit: vi.fn() },
    );
    try {
      const closedResp402 = {
        ...resp402,
        body: new TextEncoder().encode(JSON.stringify({
          error: 'payment_required',
          channelId: closedChannel.sessionId,
          minBudgetPerRequest: '10000',
          suggestedAmount: '500000',
          requiredCumulativeAmount: '200000',
        })),
      };
      const decision = await negotiatorClosed.handle402(closedResp402, peer, conn, req);
      expect(decision.action).toBe('return');
      expect(channelsClient.getSession).toHaveBeenCalledWith(closedChannel.sessionId);
      await reloadedClosed.flush();
      expect(reloadedClosed.getChannel(closedChannel.sessionId)?.status).toBe(CHANNEL_STATUS.SETTLED);
      expect(reloadedClosed.getChannel(closedChannel.sessionId)?.supersededCommittedFloor ?? null).toBeNull();
    } finally {
      negotiatorClosed.cleanup();
      await reloadedClosed.close();
    }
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
