import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { AbiCoder, keccak256 } from 'ethers';
import type { BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { ChannelStore, CHANNEL_STATUS } from '../src/payments/channel-store.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { CloseChannelRequestPayload, SpendingAuthPayload } from '@antseed/protocol/messages';
import {
  computeMetadataHash,
  decodeSpendingAuthMetadata,
  encodeMetadata,
  getServiceMetadataId,
  makeChannelsDomain,
  MAX_METADATA_SERVICES,
  OTHER_SERVICES_METADATA_ID,
  OUTPUT_IMAGE_TOKEN_EQUIVALENT,
  signSpendingAuth,
  withOtherServicesAmount,
  type SpendingAuthMetadata,
  type SpendingAuthServiceMetadata,
} from '@antseed/protocol/signatures';
import { appendWorkerTail } from '@antseed/protocol/worker-attribution';
import { fakeChannelChain } from './helpers/fake-channel-chain.js';
import {
  CLAIMED_COST_PRICING as PRICING,
  createBuyerClaimedCostFixture,
  type BuyerClaimedCostFixture,
} from './helpers/buyer-claimed-cost-fixture.js';

describe('deferred per-service attribution after capped signing', () => {
  let fixture: BuyerClaimedCostFixture;

  beforeEach(async () => {
    fixture = createBuyerClaimedCostFixture({ tempDirPrefix: 'buyer-deferred-service-attribution-' });
    await fixture.newManager();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fixture.dispose();
  });

  const signed = (): bigint => fixture.signed();
  const deliver = (requestId: string, cost: bigint, service = 'example-model'): void =>
    fixture.deliver(requestId, cost, service);
  const sellerClaims = (
    requestId: string,
    cost: bigint,
    tokens: bigint = cost,
  ): Promise<void> => fixture.sellerClaims(requestId, cost, tokens);

  const storedServiceMap = (id: string): Map<string, { amount: bigint; requests: bigint; inputTokens: bigint }> =>
    new Map(fixture.store.getServiceTotals(id).map((row) => [
      row.serviceId,
      {
        amount: BigInt(row.cumulativeAmount),
        requests: BigInt(row.cumulativeRequestCount),
        inputTokens: BigInt(row.cumulativeInputTokens),
      },
    ]));

  const assertServicesWithinSigned = (id: string, metadataHex: string, expectedSigned: bigint): void => {
    const storedSum = fixture.store.getServiceTotals(id).reduce((sum, row) => sum + BigInt(row.cumulativeAmount), 0n);
    expect(storedSum).toBeLessThanOrEqual(expectedSigned);
    const metadataSum = decodeSpendingAuthMetadata(metadataHex).services
      .reduce((sum, row) => sum + row.cumulativeAmount, 0n);
    expect(metadataSum).toBeLessThanOrEqual(expectedSigned);
    expect(storedSum).toBe(metadataSum);
  };

  const lastNonReserveSpendingAuth = (): SpendingAuthPayload => {
    const auth = [...fixture.sent].reverse().find((item) => item.reserveMaxAmount === undefined);
    expect(auth).toBeDefined();
    return auth!;
  };

  const sellerPrompt = (required: bigint, accepted: bigint = signed()): Promise<void> =>
    fixture.manager.handleNeedAuth(fixture.sellerPeerId, {
      channelId: fixture.channelId,
      requiredCumulativeAmount: required.toString(),
      currentAcceptedCumulative: accepted.toString(),
      deposit: fixture.reserve.toString(),
    }, fixture.mux);

  const openTightChannel = async (overrides: Partial<BuyerPaymentConfig>, initialAvailable = 0n): Promise<{
    setAvailable: (amount: bigint) => void;
    topUpTo: (newReserve: bigint) => Promise<void>;
  }> => {
    await fixture.newManager(overrides);
    let available = initialAvailable;
    vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available, reserved: fixture.reserve }));
    fixture.manager.setChannelDepositReader(async () => fixture.reserve);
    return {
      setAvailable: (amount: bigint) => { available = amount; },
      topUpTo: async (newReserve: bigint) => {
        available = newReserve;
        fixture.reserve = newReserve;
        await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, newReserve);
      },
    };
  };

  it('retains and drains deferred service attribution for a single response counted at a reserve-limited catch-up', async () => {
    const chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    // Exhaust the 50,000 overdraft window with a seller prompt so catch-up must reopen the response.
    await sellerPrompt(50_000n, 0n);
    expect(signed()).toBe(50_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(0n);
    fixture.sent.length = 0;

    // Single 80,000 response on model-a; reserve ceiling caps catch-up signing at 60,000.
    fixture.manager.trackRequestService('r1', 'model-a');
    deliver('r1', 80_000n, 'model-a');
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 80_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(80_000n);

    const modelAId = getServiceMetadataId('model-a');
    const cappedAuth = lastNonReserveSpendingAuth();
    expect(storedServiceMap(fixture.channelId).get(modelAId)).toEqual({
      amount: 60_000n,
      requests: 1n,
      inputTokens: 80_000n,
    });
    assertServicesWithinSigned(fixture.channelId, cappedAuth.metadata, 60_000n);

    // Reserve top-up lands; completing the same 80,000 target drains the remaining 20,000 without double-counting.
    await chain.topUpTo(120_000n);
    fixture.sent.length = 0;
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 80_000n);
    expect(signed()).toBe(80_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(80_000n);

    const completedAuth = lastNonReserveSpendingAuth();
    expect(storedServiceMap(fixture.channelId).get(modelAId)).toEqual({
      amount: 80_000n,
      requests: 1n,
      inputTokens: 80_000n,
    });
    expect(decodeSpendingAuthMetadata(completedAuth.metadata).services).toEqual([
      expect.objectContaining({
        serviceId: modelAId,
        cumulativeAmount: 80_000n,
        cumulativeRequestCount: 1n,
        cumulativeInputTokens: 80_000n,
      }),
    ]);
    assertServicesWithinSigned(fixture.channelId, completedAuth.metadata, 80_000n);
  });

  it('retains deferred attribution across a 100k + 2x40k reserve-limited catch-up and drains it after a buyer restart', async () => {
    await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 160_000n });
    // 100,000 verified and attributed to model-0, then 50,000 headroom prompt fills the overdraft window (signed=150,000).
    fixture.manager.trackRequestService('r0', 'model-0');
    deliver('r0', 100_000n, 'model-0');
    await sellerClaims('r0', 100_000n, 100_000n);
    await sellerPrompt(150_000n, 100_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(100_000n);
    expect(signed()).toBe(150_000n);
    fixture.sent.length = 0;

    // Two 40,000 responses pending; catch-up target 180,000 is reserve-capped at 160,000 (room = 60,000).
    fixture.manager.trackRequestService('r1', 'model-a');
    deliver('r1', 40_000n, 'model-a');
    fixture.manager.trackRequestService('r2', 'model-b');
    deliver('r2', 40_000n, 'model-b');
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 180_000n);
    expect(signed()).toBe(160_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(180_000n);

    const id0 = getServiceMetadataId('model-0');
    const idA = getServiceMetadataId('model-a');
    const idB = getServiceMetadataId('model-b');
    expect(storedServiceMap(fixture.channelId).get(id0)).toEqual({ amount: 100_000n, requests: 1n, inputTokens: 100_000n });
    expect(storedServiceMap(fixture.channelId).get(idA)).toEqual({ amount: 40_000n, requests: 1n, inputTokens: 40_000n });
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 20_000n, requests: 1n, inputTokens: 40_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 160_000n);

    // Simulate a buyer restart before the top-up settles and verify both the deferred 20,000
    // and the verified-cost checkpoint (180,000) survive on disk and drain cleanly after top-up.
    fixture.store.close();
    fixture.store = new ChannelStore(fixture.tempDir);
    fixture.reserve = 320_000n;
    fixture.manager = fixture.createManager({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 160_000n });
    vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: fixture.reserve }));
    fixture.manager.setChannelDepositReader(async () => fixture.reserve);
    await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, fixture.reserve);
    fixture.sent.length = 0;

    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 180_000n);
    expect(signed()).toBe(180_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(180_000n);

    const restartedAuth = lastNonReserveSpendingAuth();
    expect(storedServiceMap(fixture.channelId).get(id0)).toEqual({ amount: 100_000n, requests: 1n, inputTokens: 100_000n });
    expect(storedServiceMap(fixture.channelId).get(idA)).toEqual({ amount: 40_000n, requests: 1n, inputTokens: 40_000n });
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 40_000n, requests: 1n, inputTokens: 40_000n });
    assertServicesWithinSigned(fixture.channelId, restartedAuth.metadata, 180_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('drains multi-service deferred attribution in FIFO order while keeping sum(services) <= signed cumulative at every step', async () => {
    const chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 70_000n });
    await sellerPrompt(50_000n, 0n);
    fixture.sent.length = 0;

    fixture.manager.trackRequestService('r1', 'model-a');
    deliver('r1', 40_000n, 'model-a');
    fixture.manager.trackRequestService('r2', 'model-b');
    deliver('r2', 50_000n, 'model-b');
    fixture.manager.trackRequestService('r3', 'model-c');
    deliver('r3', 30_000n, 'model-c');

    // Step 1: catch-up to 120,000 capped at ceiling 70,000 -> model-a gets 40k, model-b gets 30k (20k deferred), model-c gets 0 (30k deferred).
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 120_000n);
    expect(signed()).toBe(70_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(120_000n);

    const idA = getServiceMetadataId('model-a');
    const idB = getServiceMetadataId('model-b');
    const idC = getServiceMetadataId('model-c');
    expect(storedServiceMap(fixture.channelId).get(idA)).toEqual({ amount: 40_000n, requests: 1n, inputTokens: 40_000n });
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 30_000n, requests: 1n, inputTokens: 50_000n });
    expect(storedServiceMap(fixture.channelId).get(idC)).toEqual({ amount: 0n, requests: 1n, inputTokens: 30_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 70_000n);

    // Step 2: partial reserve growth to 100,000 (+30,000 room) drains model-b's 20,000 first, then 10,000 of model-c.
    await chain.topUpTo(100_000n);
    chain.setAvailable(0n);
    fixture.sent.length = 0;
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 100_000n);
    expect(signed()).toBe(100_000n);
    expect(storedServiceMap(fixture.channelId).get(idA)).toEqual({ amount: 40_000n, requests: 1n, inputTokens: 40_000n });
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 50_000n, requests: 1n, inputTokens: 50_000n });
    expect(storedServiceMap(fixture.channelId).get(idC)).toEqual({ amount: 10_000n, requests: 1n, inputTokens: 30_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 100_000n);

    // Step 3: full reserve growth to 200,000 (+20,000 room) drains the remaining 20,000 of model-c.
    await chain.topUpTo(200_000n);
    fixture.sent.length = 0;
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 120_000n);
    expect(signed()).toBe(120_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(120_000n);
    expect(storedServiceMap(fixture.channelId).get(idA)).toEqual({ amount: 40_000n, requests: 1n, inputTokens: 40_000n });
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 50_000n, requests: 1n, inputTokens: 50_000n });
    expect(storedServiceMap(fixture.channelId).get(idC)).toEqual({ amount: 30_000n, requests: 1n, inputTokens: 30_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 120_000n);
  });

  it('does not mutate or drop deferred attribution when commitAuthorization fails, and retries cleanly', async () => {
    const chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    await sellerPrompt(50_000n, 0n);
    fixture.sent.length = 0;

    fixture.manager.trackRequestService('r1', 'model-a');
    deliver('r1', 80_000n, 'model-a');

    // Failure during the initial capped signing leaves ledger, verifiedCost, metadata, and deferred untouched.
    const commitSpy = vi.spyOn(fixture.store, 'commitAuthorization');
    commitSpy.mockImplementationOnce(() => {
      throw new Error('simulated initial commit failure');
    });
    await expect(fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 80_000n)).rejects.toThrow('simulated initial commit failure');
    expect(signed()).toBe(50_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(0n);
    expect(fixture.store.getServiceTotals(fixture.channelId)).toEqual([]);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();

    // Retry succeeds: 60,000 signed and 20,000 deferred.
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 80_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(80_000n);
    const queuedAfterCap = fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null;
    expect(queuedAfterCap).not.toBeNull();

    await chain.topUpTo(120_000n);
    fixture.sent.length = 0;

    // Failure during the top-up drain signing must NOT drop or mutate the queued 20,000.
    commitSpy.mockImplementationOnce(() => {
      throw new Error('simulated drain commit failure');
    });
    await expect(fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 80_000n)).rejects.toThrow('simulated drain commit failure');
    const modelAId = getServiceMetadataId('model-a');
    expect(signed()).toBe(60_000n);
    expect(storedServiceMap(fixture.channelId).get(modelAId)).toEqual({ amount: 60_000n, requests: 1n, inputTokens: 80_000n });
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBe(queuedAfterCap);

    // Retrying drains the full 20,000 exactly once and leaves no phantom deferred entry behind.
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 80_000n);
    expect(signed()).toBe(80_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(80_000n);
    expect(storedServiceMap(fixture.channelId).get(modelAId)).toEqual({ amount: 80_000n, requests: 1n, inputTokens: 80_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 80_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('retains deferred attribution on a reserve-capped NeedAuth without double-counting on post-response signing', async () => {
    const chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('r1', 'model-a');
    deliver('r1', 50_000n, 'model-a');
    await sellerClaims('r1', 50_000n, 50_000n);
    expect(signed()).toBe(50_000n);

    fixture.manager.trackRequestService('r2', 'model-b');
    deliver('r2', 15_000n, 'model-b');
    fixture.sent.length = 0;
    await sellerClaims('r2', 15_000n, 15_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(65_000n);
    const idB = getServiceMetadataId('model-b');
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 10_000n, requests: 1n, inputTokens: 15_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 60_000n);

    await chain.topUpTo(120_000n);
    fixture.sent.length = 0;
    await sellerPrompt(65_000n, 60_000n);
    expect(signed()).toBe(65_000n);
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 15_000n, requests: 1n, inputTokens: 15_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 65_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();

    // Post-response signing for r2 afterward does not double-count amount or usage.
    const { payload: closeR2 } = await fixture.manager.signPerRequestAuth(fixture.sellerPeerId, {
      requestId: 'r2',
      inputBytes: new Uint8Array(),
      outputBytes: new Uint8Array(),
      reportedInputTokens: 15_000n,
      reportedOutputTokens: 0n,
      service: 'model-b',
    });
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 15_000n, requests: 1n, inputTokens: 15_000n });
    assertServicesWithinSigned(fixture.channelId, closeR2.metadata, 65_000n);
  });

  it('does not defer unverified overclaim excess behind drained entries on a reserve-capped NeedAuth', async () => {
    const chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('r1', 'model-a');
    deliver('r1', 50_000n, 'model-a');
    await sellerClaims('r1', 50_000n, 50_000n);

    // Reserve-capped honest NeedAuth queues 5,000 for model-b.
    fixture.manager.trackRequestService('r2', 'model-b');
    deliver('r2', 15_000n, 'model-b');
    await sellerClaims('r2', 15_000n, 15_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(65_000n);

    // Raise ceiling to 90,000. A record-capped overclaiming NeedAuth on model-c (buyer cost 10,000, seller reports
    // 30,000 tokens and claims 30,000, requiring 95,000) signs +30,000 to 90,000: model-b drains 5,000, model-c
    // takes at most its verifiedCostDelta (10,002), extra signed overdraft headroom stays unattributed (14,998),
    // and the unverified overclaim excess must NOT be attributed or deferred.
    await chain.topUpTo(90_000n);
    chain.setAvailable(0n);
    fixture.manager.trackRequestService('r3', 'model-c');
    deliver('r3', 10_000n, 'model-c');
    fixture.sent.length = 0;
    await fixture.manager.handleNeedAuth(fixture.sellerPeerId, {
      channelId: fixture.channelId,
      requestId: 'r3',
      lastRequestCost: '30000',
      inputTokens: '30000',
      freshInputTokens: '30000',
      cachedInputTokens: '0',
      outputTokens: '0',
      requiredCumulativeAmount: '95000',
      currentAcceptedCumulative: '60000',
      deposit: '90000',
    }, fixture.mux);

    const idB = getServiceMetadataId('model-b');
    const idC = getServiceMetadataId('model-c');
    expect(signed()).toBe(90_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(75_002n);
    expect(storedServiceMap(fixture.channelId).get(idB)).toEqual({ amount: 15_000n, requests: 1n, inputTokens: 15_000n });
    expect(storedServiceMap(fixture.channelId).get(idC)).toEqual({ amount: 10_002n, requests: 1n, inputTokens: 30_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 90_000n);
    const totalAttributed = [...storedServiceMap(fixture.channelId).values()].reduce((sum, entry) => sum + entry.amount, 0n);
    expect(totalAttributed).toBe(75_002n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('retains deferred attribution on a ceiling-full NeedAuth across prompt, post-response signing, and buyer restart', async () => {
    const chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('f1', 'model-a');
    deliver('f1', 60_000n, 'model-a');
    await sellerClaims('f1', 60_000n, 60_000n);
    expect(signed()).toBe(60_000n);

    fixture.manager.trackRequestService('f2', 'model-c');
    deliver('f2', 25_000n, 'model-c');
    await sellerClaims('f2', 25_000n, 25_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(85_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).not.toBeNull();

    await chain.topUpTo(120_000n);
    fixture.sent.length = 0;
    await sellerPrompt(85_000n, 60_000n);
    expect(signed()).toBe(85_000n);
    const idC = getServiceMetadataId('model-c');
    expect(storedServiceMap(fixture.channelId).get(idC)?.amount).toBe(25_000n);
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 85_000n);

    // Subsequent signPerRequestAuth for f2 attributes its tokens/request once with 0 extra amount.
    const { payload: closeF2 } = await fixture.manager.signPerRequestAuth(fixture.sellerPeerId, {
      requestId: 'f2',
      inputBytes: new Uint8Array(),
      outputBytes: new Uint8Array(),
      reportedInputTokens: 25_000n,
      reportedOutputTokens: 0n,
      service: 'model-c',
    });
    expect(storedServiceMap(fixture.channelId).get(idC)).toEqual({ amount: 25_000n, requests: 1n, inputTokens: 25_000n });
    assertServicesWithinSigned(fixture.channelId, closeF2.metadata, 85_000n);

    // Restart persistence after a ceiling-full NeedAuth (no signing occurred before restart).
    await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('fr1', 'model-a');
    deliver('fr1', 60_000n, 'model-a');
    await sellerClaims('fr1', 60_000n, 60_000n);
    fixture.manager.trackRequestService('fr2', 'model-restart');
    deliver('fr2', 25_000n, 'model-restart');
    await sellerClaims('fr2', 25_000n, 25_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).not.toBeNull();

    fixture.store.close();
    fixture.store = new ChannelStore(fixture.tempDir);
    fixture.reserve = 120_000n;
    fixture.manager = fixture.createManager({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: fixture.reserve }));
    fixture.manager.setChannelDepositReader(async () => fixture.reserve);
    await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, fixture.reserve);
    fixture.sent.length = 0;

    await sellerPrompt(85_000n, 60_000n);
    expect(signed()).toBe(85_000n);
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-restart'))?.amount).toBe(25_000n);
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 85_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('retains deferred attribution on a reserve-capped signPerRequestAuth and drains it after top-up', async () => {
    const chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('p1', 'model-a');
    deliver('p1', 50_000n, 'model-a');
    await sellerClaims('p1', 50_000n, 50_000n);
    fixture.manager.trackRequestService('p2', 'model-d');
    deliver('p2', 25_000n, 'model-d');
    const { payload: cappedPost } = await fixture.manager.signPerRequestAuth(fixture.sellerPeerId, {
      requestId: 'p2',
      inputBytes: new Uint8Array(),
      outputBytes: new Uint8Array(),
      reportedInputTokens: 25_000n,
      reportedOutputTokens: 0n,
      service: 'model-d',
    });
    expect(BigInt(cappedPost.cumulativeAmount)).toBe(60_000n);
    const idD = getServiceMetadataId('model-d');
    expect(storedServiceMap(fixture.channelId).get(idD)).toEqual({ amount: 10_000n, requests: 1n, inputTokens: 25_000n });
    assertServicesWithinSigned(fixture.channelId, cappedPost.metadata, 60_000n);

    await chain.topUpTo(120_000n);
    fixture.sent.length = 0;
    await sellerPrompt(75_000n, 60_000n);
    expect(signed()).toBe(75_000n);
    expect(storedServiceMap(fixture.channelId).get(idD)).toEqual({ amount: 25_000n, requests: 1n, inputTokens: 25_000n });
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 75_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('drains deferred attribution on uncapped close from unattributed headroom, leaves capped close untouched, and rolls back on commit failure', async () => {
    await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    // Pre-sign 60,000 up to the reserve ceiling: 30,000 attributed to model-a, 30,000 unattributed headroom.
    fixture.manager.trackRequestService('c1', 'model-a');
    deliver('c1', 30_000n, 'model-a');
    await fixture.manager.handleNeedAuth(fixture.sellerPeerId, {
      channelId: fixture.channelId,
      requestId: 'c1',
      lastRequestCost: '30000',
      inputTokens: '30000',
      freshInputTokens: '30000',
      cachedInputTokens: '0',
      outputTokens: '0',
      requiredCumulativeAmount: '60000',
      currentAcceptedCumulative: '0',
      deposit: '60000',
    }, fixture.mux);
    expect(signed()).toBe(60_000n);

    // Ceiling-full NeedAuth queues 20,000 for model-b without signing.
    fixture.manager.trackRequestService('c2', 'model-b');
    deliver('c2', 20_000n, 'model-b');
    await sellerClaims('c2', 20_000n, 20_000n);
    const queuedBeforeClose = fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null;
    expect(queuedBeforeClose).not.toBeNull();
    const idA = getServiceMetadataId('model-a');
    const idB = getServiceMetadataId('model-b');

    // 1. Capped close (maxCumulative < signedCumulative) must leave queue, metadata, and persisted row untouched.
    const cappedClose = await fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId, { maxCumulative: 50_000n });
    expect(cappedClose.cumulativeAmount).toBe('50000');
    expect(storedServiceMap(fixture.channelId).get(idA)?.amount).toBe(30_000n);
    expect(storedServiceMap(fixture.channelId).get(idB)).toBeUndefined();
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBe(queuedBeforeClose);

    // 2. Failed commit on uncapped close leaves queue and service totals intact.
    const commitSpy = vi.spyOn(fixture.store, 'commitAuthorization');
    commitSpy.mockImplementationOnce(() => {
      throw new Error('simulated close commit failure');
    });
    await expect(fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId)).rejects.toThrow('simulated close commit failure');
    expect(storedServiceMap(fixture.channelId).get(idB)).toBeUndefined();
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBe(queuedBeforeClose);

    // 3. Uncapped close drains the queued 20,000 into the 30,000 unattributed headroom and clears the persisted blob.
    const uncappedClose = await fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId);
    expect(uncappedClose.cumulativeAmount).toBe('60000');
    expect(storedServiceMap(fixture.channelId).get(idA)?.amount).toBe(30_000n);
    expect(storedServiceMap(fixture.channelId).get(idB)?.amount).toBe(20_000n);
    assertServicesWithinSigned(fixture.channelId, uncappedClose.metadata!, 60_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('leaves no deferred attribution entries when disableMetadataV2Services is true while keeping the verified-cost checkpoint until paid', async () => {
    const chain = await openTightChannel({
      maxPerRequestUsdc: 50_000n,
      maxReserveAmountUsdc: 60_000n,
      disableMetadataV2Services: true,
    });
    await sellerPrompt(50_000n, 0n);
    fixture.manager.trackRequestService('r1', 'model-a');
    deliver('r1', 80_000n, 'model-a');
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 80_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.store.getServiceTotals(fixture.channelId)).toEqual([]);
    const checkpoint = JSON.parse(fixture.store.getChannel(fixture.channelId)!.deferredServiceAttribution!) as {
      cumulative: string;
      verifiedCost?: string;
      entries: unknown[];
    };
    expect(checkpoint).toEqual({ cumulative: '60000', verifiedCost: '80000', entries: [] });

    await chain.topUpTo(120_000n);
    await fixture.manager.extendCurrentSpendingAuth(fixture.sellerPeerId, 10_000n, fixture.mux, 80_000n);
    expect(signed()).toBe(80_000n);
    expect(fixture.store.getServiceTotals(fixture.channelId)).toEqual([]);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('clears deferred attribution on retireSession/cleanupSession on the same manager and ignores stale blobs on adoptPersistedAuthorization', async () => {
    const chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('p1', 'model-leaked');
    deliver('p1', 80_000n, 'model-leaked');
    await fixture.manager.signPerRequestAuth(fixture.sellerPeerId, {
      requestId: 'p1',
      inputBytes: new Uint8Array(),
      outputBytes: new Uint8Array(),
      reportedInputTokens: 80_000n,
      reportedOutputTokens: 0n,
      service: 'model-leaked',
    });
    expect(signed()).toBe(60_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).not.toBeNull();
    const leakedId = getServiceMetadataId('model-leaked');
    expect(storedServiceMap(fixture.channelId).get(leakedId)?.amount).toBe(60_000n);

    // While in-memory deferred state is non-empty, adoptPersistedAuthorization resets it via _dropRequestRecords
    // and ignores a persisted blob whose cumulative does not match the adopted row's authMax (including its verifiedCost).
    const adopted = fixture.store.getChannel(fixture.channelId)!;
    const staleBlob = JSON.stringify({ cumulative: '10000', verifiedCost: '999999', entries: [['model-stale', '20000']] });
    fixture.manager.adoptPersistedAuthorization({ ...adopted, deferredServiceAttribution: staleBlob });
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(60_000n);
    await chain.topUpTo(120_000n);
    await sellerPrompt(80_000n, 60_000n);
    expect(signed()).toBe(80_000n);
    expect(storedServiceMap(fixture.channelId).get(leakedId)?.amount).toBe(60_000n);
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-stale'))).toBeUndefined();

    // Backward compatibility: a persisted blob without verifiedCost still restores its deferred entries cleanly.
    const legacyBlob = JSON.stringify({ cumulative: '80000', entries: [['model-legacy', '10000']] });
    fixture.manager.adoptPersistedAuthorization({ ...fixture.store.getChannel(fixture.channelId)!, deferredServiceAttribution: legacyBlob });
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(80_000n);
    await sellerPrompt(90_000n, 80_000n);
    expect(signed()).toBe(90_000n);
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-legacy'))?.amount).toBe(10_000n);

    // Re-queue deferred attribution, retire on the SAME manager (calls cleanupSession), and open a fresh channel
    // on that same manager: neither the old session nor the fresh channel may inherit queued entries.
    await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('p2', 'model-leaked');
    deliver('p2', 80_000n, 'model-leaked');
    await fixture.manager.signPerRequestAuth(fixture.sellerPeerId, {
      requestId: 'p2',
      inputBytes: new Uint8Array(),
      outputBytes: new Uint8Array(),
      reportedInputTokens: 80_000n,
      reportedOutputTokens: 0n,
      service: 'model-leaked',
    });
    expect(signed()).toBe(60_000n);
    fixture.manager.retireSession(fixture.sellerPeerId, CHANNEL_STATUS.SETTLED, 60_000n);
    fixture.reserve = 120_000n;
    const freshChannelId = await fixture.manager.authorizeSpending(fixture.sellerPeerId, fixture.mux, 10_000n, fixture.reserve, PRICING);
    expect(freshChannelId).not.toBe(fixture.channelId);
    fixture.channelId = freshChannelId;
    await fixture.manager.handleAuthAck(fixture.sellerPeerId, { channelId: fixture.channelId });
    fixture.sent.length = 0;

    await sellerPrompt(30_000n, 0n);
    expect(signed()).toBe(30_000n);
    expect(fixture.store.getServiceTotals(fixture.channelId)).toEqual([]);
  });

  it('merges adjacent same-service deferred entries while preserving strict FIFO on partial drain of 32+ alternating services and folding tail overflow into OTHER_SERVICES_METADATA_ID', async () => {
    let chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('fill', 'model-fill');
    deliver('fill', 60_000n, 'model-fill');
    await sellerClaims('fill', 60_000n, 60_000n);
    expect(signed()).toBe(60_000n);

    // Adjacent same-service entries (A, A -> A) merge in place without consuming extra FIFO slots.
    for (const reqId of ['adj-1', 'adj-2']) {
      fixture.manager.trackRequestService(reqId, 'model-adj');
      deliver(reqId, 500n, 'model-adj');
      await sellerClaims(reqId, 500n, 500n);
    }
    const afterAdj = JSON.parse(fixture.store.getChannel(fixture.channelId)!.deferredServiceAttribution!) as { entries: Array<[string | null, string]> };
    expect(afterAdj.entries).toEqual([['model-adj', '1000']]);

    // Start fresh to verify 40 alternating A, B, A, B, ... entries of 1,000 each.
    chain = await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('fill-2', 'model-fill');
    deliver('fill-2', 60_000n, 'model-fill');
    await sellerClaims('fill-2', 60_000n, 60_000n);
    expect(signed()).toBe(60_000n);

    for (let i = 0; i < 40; i += 1) {
      const svc = i % 2 === 0 ? 'model-alt-a' : 'model-alt-b';
      const reqId = `fifo-alt-${i}`;
      fixture.manager.trackRequestService(reqId, svc);
      deliver(reqId, 1_000n, svc);
      await sellerClaims(reqId, 1_000n, 1_000n);
    }

    const raw = fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution;
    expect(raw).toBeTypeOf('string');
    const parsed = JSON.parse(raw!) as { entries: Array<[string | null, string]> };
    expect(parsed.entries).toHaveLength(MAX_METADATA_SERVICES);
    expect(parsed.entries[0]).toEqual(['model-alt-a', '1000']);
    expect(parsed.entries[1]).toEqual(['model-alt-b', '1000']);
    expect(parsed.entries[MAX_METADATA_SERVICES - 1]).toEqual([null, '9000']);

    // Partial drain of 2,000 must attribute 1,000 to A and 1,000 to B (strict FIFO), never 2,000 to A and 0 to B.
    await chain.topUpTo(200_000n);
    fixture.sent.length = 0;
    await sellerPrompt(62_000n, 60_000n);
    expect(signed()).toBe(62_000n);
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-alt-a'))?.amount).toBe(1_000n);
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-alt-b'))?.amount).toBe(1_000n);
    expect(storedServiceMap(fixture.channelId).get(OTHER_SERVICES_METADATA_ID)).toBeUndefined();
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 62_000n);

    // Full drain: 31-entry FIFO prefix gives 16,000 to A and 15,000 to B; remaining 9,000 lands in OTHER_SERVICES_METADATA_ID.
    fixture.sent.length = 0;
    await sellerPrompt(100_000n, 62_000n);
    expect(signed()).toBe(100_000n);
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-alt-a'))?.amount).toBe(16_000n);
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-alt-b'))?.amount).toBe(15_000n);
    expect(storedServiceMap(fixture.channelId).get(OTHER_SERVICES_METADATA_ID)?.amount).toBe(9_000n);
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 100_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('folds overflow beyond MAX_METADATA_SERVICES - 1 distinct clipped services into OTHER_SERVICES_METADATA_ID instead of a named service, across restart', async () => {
    await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    // Fill the ceiling with model-fill so model-fill is already an explicit service in metadata.services.
    fixture.manager.trackRequestService('fill', 'model-fill');
    deliver('fill', 60_000n, 'model-fill');
    await sellerClaims('fill', 60_000n, 60_000n);
    expect(signed()).toBe(60_000n);

    // Clip 34 distinct services at the stuck ceiling:
    // - 31 distinct services (svc-01..svc-31) at 1,000 each
    // - model-fill (32nd distinct queued service, already explicit in metadata.services) at 2,000
    // - svc-overflow-1 (33rd) at 5,000 and svc-overflow-2 (34th) at 7,000
    const namedLimit = MAX_METADATA_SERVICES - 1;
    for (let i = 1; i <= namedLimit; i += 1) {
      const svc = `svc-${String(i).padStart(2, '0')}`;
      const reqId = `clip-${i}`;
      fixture.manager.trackRequestService(reqId, svc);
      deliver(reqId, 1_000n, svc);
      await sellerClaims(reqId, 1_000n, 1_000n);
    }
    for (const [reqId, svc, cost] of [
      ['clip-32', 'model-fill', 2_000n],
      ['clip-33', 'svc-overflow-1', 5_000n],
      ['clip-34', 'svc-overflow-2', 7_000n],
    ] as const) {
      fixture.manager.trackRequestService(reqId, svc);
      deliver(reqId, cost, svc);
      await sellerClaims(reqId, cost, cost);
    }
    expect(signed()).toBe(60_000n);

    const rawBeforeRestart = fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution;
    expect(rawBeforeRestart).toBeTypeOf('string');
    const parsedBeforeRestart = JSON.parse(rawBeforeRestart!) as { entries: Array<[string | null, string]> };
    expect(parsedBeforeRestart.entries.length).toBeLessThanOrEqual(MAX_METADATA_SERVICES);

    // Restart buyer so the persisted overflow entry round-trips through encode/decode.
    fixture.store.close();
    fixture.store = new ChannelStore(fixture.tempDir);
    fixture.reserve = 200_000n;
    fixture.manager = fixture.createManager({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 60_000n });
    vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: fixture.reserve }));
    fixture.manager.setChannelDepositReader(async () => fixture.reserve);
    await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, fixture.reserve);
    fixture.sent.length = 0;

    // Step 1: +40,000 room drains svc-01..svc-31 (31,000) and 9,000 of the 14,000 overflow, leaving 5,000.
    await sellerPrompt(100_000n, 60_000n);
    expect(signed()).toBe(100_000n);
    const modelFillId = getServiceMetadataId('model-fill');
    expect(
      storedServiceMap(fixture.channelId).get(modelFillId)?.amount,
      '32nd deferred service must not receive overflow spend',
    ).toBe(60_000n);
    expect(storedServiceMap(fixture.channelId).get(OTHER_SERVICES_METADATA_ID)?.amount).toBe(10_000n);
    const rawPartial = fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution;
    expect(rawPartial).toBeTypeOf('string');
    expect((JSON.parse(rawPartial!) as { entries: Array<[string | null, string]> }).entries).toEqual([[null, '5000']]);
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 100_000n);

    // Step 2: +5,000 room finishes draining the dedicated overflow entry into OTHER_SERVICES_METADATA_ID.
    fixture.sent.length = 0;
    await sellerPrompt(105_000n, 100_000n);
    expect(signed()).toBe(105_000n);
    expect(storedServiceMap(fixture.channelId).get(modelFillId)?.amount).toBe(60_000n);
    for (let i = 1; i <= namedLimit - 1; i += 1) {
      const svcId = getServiceMetadataId(`svc-${String(i).padStart(2, '0')}`);
      expect(storedServiceMap(fixture.channelId).get(svcId)?.amount).toBe(1_000n);
    }
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId(`svc-${namedLimit}`))).toBeUndefined();
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('svc-overflow-1'))).toBeUndefined();
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('svc-overflow-2'))).toBeUndefined();
    expect(storedServiceMap(fixture.channelId).get(OTHER_SERVICES_METADATA_ID)?.amount).toBe(15_000n);
    expect(parsedBeforeRestart.entries).toHaveLength(MAX_METADATA_SERVICES);
    expect(parsedBeforeRestart.entries[MAX_METADATA_SERVICES - 1]).toEqual([null, '14000']);
    expect(decodeSpendingAuthMetadata(lastNonReserveSpendingAuth().metadata).services).toHaveLength(MAX_METADATA_SERVICES);
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 105_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();

    // Fresh channel with zero pre-existing services: 1st..31st (including a real service literally named 'null')
    // each keep only their own spend while services 32..34 land in OTHER_SERVICES_METADATA_ID across restart.
    await openTightChannel({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: 60_000n });
    await sellerPrompt(60_000n, 0n);
    expect(signed()).toBe(60_000n);
    for (let i = 1; i <= namedLimit; i += 1) {
      const svc = i === 1 ? 'null' : `fresh-${String(i).padStart(2, '0')}`;
      const reqId = `fresh-${i}`;
      fixture.manager.trackRequestService(reqId, svc);
      deliver(reqId, 1_000n, svc);
      await sellerClaims(reqId, 1_000n, 1_000n);
    }
    for (const [reqId, svc, cost] of [
      ['fresh-32', 'fresh-32', 2_000n],
      ['fresh-33', 'fresh-33', 5_000n],
      ['fresh-34', 'fresh-34', 7_000n],
    ] as const) {
      fixture.manager.trackRequestService(reqId, svc);
      deliver(reqId, cost, svc);
      await sellerClaims(reqId, cost, cost);
    }

    fixture.store.close();
    fixture.store = new ChannelStore(fixture.tempDir);
    fixture.reserve = 60_000n;
    fixture.manager = fixture.createManager({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: 60_000n });
    vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: fixture.reserve }));
    fixture.manager.setChannelDepositReader(async () => fixture.reserve);
    await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, fixture.reserve);

    const closeReq = await fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId);
    expect(closeReq.cumulativeAmount).toBe('60000');
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('null'))?.amount).toBe(1_000n);
    for (let i = 2; i <= namedLimit; i += 1) {
      const svcId = getServiceMetadataId(`fresh-${String(i).padStart(2, '0')}`);
      expect(storedServiceMap(fixture.channelId).get(svcId)?.amount).toBe(1_000n);
    }
    for (const overflowSvc of ['fresh-32', 'fresh-33', 'fresh-34']) {
      expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId(overflowSvc))).toBeUndefined();
    }
    expect(storedServiceMap(fixture.channelId).get(OTHER_SERVICES_METADATA_ID)?.amount).toBe(14_000n);
    expect(decodeSpendingAuthMetadata(closeReq.metadata!).services).toHaveLength(MAX_METADATA_SERVICES);
    assertServicesWithinSigned(fixture.channelId, closeReq.metadata!, 60_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('restores verifiedCost with deferred spend across restart when maxPerRequestUsdc is 0n', async () => {
    await openTightChannel({ maxPerRequestUsdc: 0n, maxReserveAmountUsdc: 60_000n });
    fixture.manager.trackRequestService('z1', 'model-a');
    deliver('z1', 60_000n, 'model-a');
    await sellerClaims('z1', 60_000n, 60_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(60_000n);

    fixture.manager.trackRequestService('z2', 'model-c');
    deliver('z2', 25_000n, 'model-c');
    await sellerClaims('z2', 25_000n, 25_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(85_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).not.toBeNull();

    // Restart with zero overdraft window (maxPerRequestUsdc: 0n).
    fixture.store.close();
    fixture.store = new ChannelStore(fixture.tempDir);
    fixture.reserve = 120_000n;
    fixture.manager = fixture.createManager({ maxPerRequestUsdc: 0n, maxReserveAmountUsdc: 60_000n });
    vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: fixture.reserve }));
    fixture.manager.setChannelDepositReader(async () => fixture.reserve);
    await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, fixture.reserve);
    fixture.sent.length = 0;

    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(85_000n);
    await sellerPrompt(85_000n, 60_000n);
    expect(signed()).toBe(85_000n);
    expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-c'))?.amount).toBe(25_000n);
    assertServicesWithinSigned(fixture.channelId, lastNonReserveSpendingAuth().metadata, 85_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('restores verifiedCost across restart when disableMetadataV2Services is true and maxPerRequestUsdc is 0n', async () => {
    await openTightChannel({
      maxPerRequestUsdc: 0n,
      maxReserveAmountUsdc: 60_000n,
      disableMetadataV2Services: true,
    });
    fixture.manager.trackRequestService('d1', 'model-a');
    deliver('d1', 60_000n, 'model-a');
    await sellerClaims('d1', 60_000n, 60_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(60_000n);

    fixture.manager.trackRequestService('d2', 'model-b');
    deliver('d2', 25_000n, 'model-b');
    await sellerClaims('d2', 25_000n, 25_000n);
    expect(signed()).toBe(60_000n);
    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(85_000n);
    expect(fixture.store.getServiceTotals(fixture.channelId)).toEqual([]);
    expect(JSON.parse(fixture.store.getChannel(fixture.channelId)!.deferredServiceAttribution!)).toEqual({
      cumulative: '60000',
      verifiedCost: '85000',
      entries: [],
      pendingUsage: [{
        service: null,
        requests: '1',
        inputTokens: '25000',
        cachedInputTokens: '0',
        outputTokens: '0',
        outputImages: '0',
        videoGenerations: '0',
        videoSeconds: '0',
        inputCharacters: '0',
      }],
    });

    // Restart with disableMetadataV2Services: true and zero overdraft window.
    fixture.store.close();
    fixture.store = new ChannelStore(fixture.tempDir);
    fixture.reserve = 120_000n;
    fixture.manager = fixture.createManager({
      maxPerRequestUsdc: 0n,
      maxReserveAmountUsdc: 60_000n,
      disableMetadataV2Services: true,
    });
    vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: fixture.reserve }));
    fixture.manager.setChannelDepositReader(async () => fixture.reserve);
    await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, fixture.reserve);
    fixture.sent.length = 0;

    expect(fixture.manager.getVerifiedCost(fixture.sellerPeerId)).toBe(85_000n);
    await sellerPrompt(85_000n, 60_000n);
    expect(signed()).toBe(85_000n);
    expect(fixture.store.getServiceTotals(fixture.channelId)).toEqual([]);
    const postRestartMeta = decodeSpendingAuthMetadata(lastNonReserveSpendingAuth().metadata);
    expect(postRestartMeta.cumulativeRequestCount).toBe(2n);
    expect(postRestartMeta.cumulativeInputTokens).toBe(85_000n);
    expect(postRestartMeta.services).toEqual([]);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();
  });

  it('hydrates signed metadata counters from latestMetadata across restart after non-signing recordAndPersistTokens without double-counting deferred usage', async () => {
    await openTightChannel({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 100_000n });
    // Pre-sign 50,000 headroom with 0 requests and 0 tokens in signed metadata.
    await sellerPrompt(50_000n, 0n);
    expect(signed()).toBe(50_000n);

    // Response 1 is covered by signed headroom: estimateCostFromResponse updates raw counters via
    // recordAndPersistTokens, and NeedAuth saves Response 1 into pendingUsage without signing.
    fixture.manager.trackRequestService('headroom-1', 'model-a');
    fixture.manager.recordDeliveredResponse(fixture.sellerPeerId, 'headroom-1', {
      costUsdc: 10_000n,
      service: 'model-a',
      usage: { inputTokens: 10_000n, cachedInputTokens: 0n, outputTokens: 200n },
    });
    fixture.manager.recordAndPersistTokens(fixture.sellerPeerId, 10_000, 200);
    await fixture.manager.handleNeedAuth(fixture.sellerPeerId, {
      channelId: fixture.channelId,
      requestId: 'headroom-1',
      requiredCumulativeAmount: '10000',
      currentAcceptedCumulative: '50000',
      deposit: fixture.reserve.toString(),
      lastRequestCost: '10000',
      inputTokens: '10000',
      outputTokens: '200',
    }, fixture.mux);
    expect(signed()).toBe(50_000n);
    expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).not.toBeNull();

    // Intervening non-signing raw counter update (e.g. non-payment error response) overwrites the
    // channel row's display columns without advancing latestMetadata.
    fixture.manager.recordAndPersistTokens(fixture.sellerPeerId, 5_000, 100);
    expect(fixture.store.getChannel(fixture.channelId)?.requestCount).toBe(2);
    expect(fixture.store.getChannel(fixture.channelId)?.tokensDelivered).toBe('15000');
    expect(fixture.store.getChannel(fixture.channelId)?.previousConsumption).toBe('300');

    // Restart buyer and close: pendingUsage must drain onto the signed baseline (0/0/0), not the
    // overwritten raw display columns (15000/300/2).
    fixture.store.close();
    fixture.store = new ChannelStore(fixture.tempDir);
    fixture.manager = fixture.createManager({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: 100_000n });
    vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: fixture.reserve }));
    fixture.manager.setChannelDepositReader(async () => fixture.reserve);

    const closeReq = await fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId);
    expect(closeReq.cumulativeAmount).toBe('50000');
    const decoded = decodeSpendingAuthMetadata(closeReq.metadata!);
    expect(decoded.cumulativeRequestCount).toBe(1n);
    expect(decoded.cumulativeInputTokens).toBe(10_000n);
    expect(decoded.cumulativeOutputTokens).toBe(200n);
    expect(decoded.services).toEqual([
      expect.objectContaining({
        serviceId: getServiceMetadataId('model-a'),
        cumulativeAmount: 10_000n,
        cumulativeRequestCount: 1n,
        cumulativeInputTokens: 10_000n,
        cumulativeOutputTokens: 200n,
      }),
    ]);
  });

  describe('seller settlement of same-amount close attribution updates', () => {
    const CHANNELS_CONTRACT = '0x' + 'cc'.repeat(20);
    const CHAIN_ID = 31337;

    const createSeller = (subDir: string, sellerKeyHex: string, buyerAddress: string, reserve: bigint) => {
      const sellerIdentity = identityFromPrivateKeyHex(sellerKeyHex);
      const sellerStore = new ChannelStore(subDir);
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: CHAIN_ID,
        channelsContractAddress: CHANNELS_CONTRACT,
        dataDir: subDir,
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: reserve.toString(),
      }, sellerStore);
      const chain = fakeChannelChain(seller.channelsClient, {
        buyerAddress,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: reserve,
      });
      const sellerMux = {
        sendAuthAck: vi.fn(),
        sendNeedAuth: vi.fn(),
      } as unknown as PaymentMux;
      return { sellerIdentity, sellerStore, seller, chain, sellerMux };
    };

    const signCloseMeta = async (
      channelId: string,
      cumulativeAmount: bigint,
      metadata: SpendingAuthMetadata,
    ): Promise<CloseChannelRequestPayload> => {
      const encoded = encodeMetadata(metadata);
      const metadataHash = computeMetadataHash(metadata);
      const spendingAuthSig = await signSpendingAuth(
        fixture.identity.wallet,
        makeChannelsDomain(CHAIN_ID, CHANNELS_CONTRACT),
        { channelId, cumulativeAmount, metadataHash },
      );
      return {
        version: 1,
        channelId,
        cumulativeAmount: cumulativeAmount.toString(),
        metadataHash,
        metadata: encoded,
        spendingAuthSig,
      };
    };

    it('adopts a restarted buyer same-amount close auth draining deferred service attribution and settles it on-chain', async () => {
      const sellerReserve = 60_000n;
      const sellerIdentity = identityFromPrivateKeyHex('31'.repeat(32));
      fixture.sellerPeerId = sellerIdentity.peerId;
      await fixture.newManager({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: sellerReserve });
      const { sellerStore, seller, chain, sellerMux } = createSeller(
        join(fixture.tempDir, 'seller-close-drain'),
        '31'.repeat(32),
        fixture.identity.wallet.address,
        sellerReserve,
      );
      try {
        // Open channel on seller using the buyer's real opening ReserveAuth.
        const stored = fixture.store.getChannel(fixture.channelId)!;
        const openingReserve: SpendingAuthPayload = {
          channelId: fixture.channelId,
          cumulativeAmount: '0',
          metadataHash: computeMetadataHash({
            cumulativeInputTokens: 0n,
            cumulativeOutputTokens: 0n,
            cumulativeRequestCount: 0n,
            services: [],
          }),
          metadata: encodeMetadata({
            cumulativeInputTokens: 0n,
            cumulativeOutputTokens: 0n,
            cumulativeRequestCount: 0n,
            services: [],
          }),
          spendingAuthSig: stored.latestReserveAuthSig!,
          reserveSalt: stored.reserveSalt!,
          reserveMaxAmount: sellerReserve.toString(),
          reserveDeadline: stored.latestReserveDeadline!,
        };
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, openingReserve, sellerMux)).resolves.toBe('reserved');

        // Buyer signs 60,000 headroom-only auth and seller accepts it (empty services).
        await sellerPrompt(60_000n, 0n);
        expect(signed()).toBe(60_000n);
        const originalAuth = lastNonReserveSpendingAuth();
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, originalAuth, sellerMux)).resolves.toBe('accepted');
        expect(decodeSpendingAuthMetadata(originalAuth.metadata).services).toEqual([]);

        // Two delivered responses are counted inside headroom without advancing signed cumulative,
        // so both defer their per-service attribution.
        fixture.manager.trackRequestService('close-drain-r1', 'model-a');
        deliver('close-drain-r1', 20_000n, 'model-a');
        await fixture.sellerClaims('close-drain-r1', 20_000n, 20_000n, undefined, 20_000n);

        fixture.manager.trackRequestService('close-drain-r2', 'model-b');
        deliver('close-drain-r2', 15_000n, 'model-b');
        await fixture.sellerClaims('close-drain-r2', 15_000n, 15_000n, undefined, 35_000n);

        expect(signed()).toBe(60_000n);
        expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).not.toBeNull();

        // Restart buyer and build same-amount close authorization draining deferred entries.
        fixture.store.close();
        fixture.store = new ChannelStore(fixture.tempDir);
        fixture.reserve = sellerReserve;
        fixture.manager = fixture.createManager({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: sellerReserve });
        vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: sellerReserve }));
        fixture.manager.setChannelDepositReader(async () => sellerReserve);
        await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, sellerReserve);

        const closeReq = await fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId);
        expect(closeReq.cumulativeAmount).toBe('60000');
        expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();

        // Close through the real SellerPaymentManager and inspect the metadata submitted to channelsClient.close().
        const closeResult = await seller.handleCloseChannelRequest(fixture.identity.peerId, closeReq, sellerMux);
        expect(closeResult.status).toBe('closed');
        expect(chain.close).toHaveBeenCalledTimes(1);
        const settledMetadataHex = chain.close.mock.calls[0]![3] as string;
        const settledServices = new Map(
          decodeSpendingAuthMetadata(settledMetadataHex).services.map((entry) => [entry.serviceId, entry.cumulativeAmount]),
        );
        expect(settledServices.get(getServiceMetadataId('model-a'))).toBe(20_000n);
        expect(settledServices.get(getServiceMetadataId('model-b'))).toBe(15_000n);
      } finally {
        sellerStore.close();
      }
    });

    it('ignores same-amount close auths that regress any counter, lower or drop a service, regress worker credit, duplicate serviceId, downgrade version, make no counter advance, or exceed cumulativeAmount', async () => {
      const sellerReserve = 60_000n;
      const workerAddr = identityFromPrivateKeyHex('44'.repeat(32)).wallet.address;
      const zeroWorkerAddr = identityFromPrivateKeyHex('45'.repeat(32)).wallet.address;
      const baseMeta: SpendingAuthMetadata = {
        cumulativeInputTokens: 100n,
        cumulativeOutputTokens: 200n,
        cumulativeRequestCount: 3n,
        cumulativeOutputImages: 4n,
        cumulativeVideoGenerations: 1n,
        cumulativeVideoSeconds: 5n,
        cumulativeInputCharacters: 50n,
        services: [
          {
            serviceId: getServiceMetadataId('model-a'),
            cumulativeAmount: 10_000n,
            cumulativeInputTokens: 60n,
            cumulativeCachedInputTokens: 20n,
            cumulativeOutputTokens: 120n,
            cumulativeRequestCount: 2n,
            cumulativeOutputImages: 2n,
            cumulativeVideoGenerations: 1n,
            cumulativeVideoSeconds: 5n,
            cumulativeInputCharacters: 30n,
          },
          {
            serviceId: getServiceMetadataId('model-b'),
            cumulativeAmount: 5_000n,
            cumulativeInputTokens: 40n,
            cumulativeCachedInputTokens: 10n,
            cumulativeOutputTokens: 80n,
            cumulativeRequestCount: 1n,
            cumulativeOutputImages: 2n,
            cumulativeVideoGenerations: 0n,
            cumulativeVideoSeconds: 0n,
            cumulativeInputCharacters: 20n,
          },
        ],
        workers: [
          { worker: workerAddr, cumulativeAmount: 10_000n },
          { worker: zeroWorkerAddr, cumulativeAmount: 0n },
        ],
      };

      const cloneMeta = (): SpendingAuthMetadata => ({
        ...baseMeta,
        services: baseMeta.services!.map((entry) => ({ ...entry })),
        workers: baseMeta.workers!.map((entry) => ({ ...entry })),
      });

      const coder = AbiCoder.defaultAbiCoder();
      const SERVICE_TUPLE_V5 =
        'tuple(bytes32 serviceId,uint256 cumulativeAmount,uint256 cumulativeInputTokens,uint256 cumulativeCachedInputTokens,uint256 cumulativeOutputTokens,uint256 cumulativeRequestCount,uint256 cumulativeOutputImages,uint256 cumulativeVideoGenerations,uint256 cumulativeVideoSeconds,uint256 cumulativeInputCharacters)[]';
      const SERVICE_TUPLE_V4 =
        'tuple(bytes32 serviceId,uint256 cumulativeAmount,uint256 cumulativeInputTokens,uint256 cumulativeCachedInputTokens,uint256 cumulativeOutputTokens,uint256 cumulativeRequestCount,uint256 cumulativeOutputImages,uint256 cumulativeVideoGenerations,uint256 cumulativeVideoSeconds)[]';

      const signRawCloseBytes = async (
        channelId: string,
        cumulativeAmount: bigint,
        encodedMetadata: string,
      ): Promise<CloseChannelRequestPayload> => {
        const metadataHash = keccak256(encodedMetadata);
        const spendingAuthSig = await signSpendingAuth(
          fixture.identity.wallet,
          makeChannelsDomain(CHAIN_ID, CHANNELS_CONTRACT),
          { channelId, cumulativeAmount, metadataHash },
        );
        return {
          version: 1,
          channelId,
          cumulativeAmount: cumulativeAmount.toString(),
          metadataHash,
          metadata: encodedMetadata,
          spendingAuthSig,
        };
      };

      const invalidCases: Array<{
        name: string;
        baseOverride?: SpendingAuthMetadata;
        build: (channelId: string) => Promise<CloseChannelRequestPayload>;
      }> = [
        ...[
          {
            name: 'regresses top-level inputTokens',
            mutate: (m: SpendingAuthMetadata) => { m.cumulativeInputTokens = 99n; m.services![0]!.cumulativeAmount = 20_000n; },
          },
          {
            name: 'regresses top-level outputTokens',
            mutate: (m: SpendingAuthMetadata) => { m.cumulativeOutputTokens = 199n; m.services![0]!.cumulativeAmount = 20_000n; },
          },
          {
            name: 'regresses top-level requestCount',
            mutate: (m: SpendingAuthMetadata) => { m.cumulativeRequestCount = 2n; m.services![0]!.cumulativeAmount = 20_000n; },
          },
          {
            name: 'regresses top-level outputImages',
            mutate: (m: SpendingAuthMetadata) => { m.cumulativeOutputImages = 3n; m.services![0]!.cumulativeAmount = 20_000n; },
          },
          {
            name: 'regresses top-level videoGenerations',
            mutate: (m: SpendingAuthMetadata) => { m.cumulativeVideoGenerations = 0n; m.services![0]!.cumulativeAmount = 20_000n; },
          },
          {
            name: 'regresses top-level videoSeconds',
            mutate: (m: SpendingAuthMetadata) => { m.cumulativeVideoSeconds = 4n; m.services![0]!.cumulativeAmount = 20_000n; },
          },
          {
            name: 'regresses top-level inputCharacters',
            mutate: (m: SpendingAuthMetadata) => { m.cumulativeInputCharacters = 49n; m.services![0]!.cumulativeAmount = 20_000n; },
          },
          {
            name: 'regresses per-service cachedInputTokens',
            mutate: (m: SpendingAuthMetadata) => { m.services![0]!.cumulativeCachedInputTokens = 19n; m.services![0]!.cumulativeAmount = 20_000n; },
          },
          {
            name: 'lowers an existing service amount while raising another',
            mutate: (m: SpendingAuthMetadata) => { m.services![0]!.cumulativeAmount = 25_000n; m.services![1]!.cumulativeAmount = 4_999n; },
          },
          {
            name: 'drops an existing service entry',
            mutate: (m: SpendingAuthMetadata) => { m.services = [m.services![0]!]; m.services[0]!.cumulativeAmount = 25_000n; },
          },
          {
            name: 'lowers worker credit',
            mutate: (m: SpendingAuthMetadata) => {
              m.workers = [{ worker: workerAddr, cumulativeAmount: 9_999n }, { worker: zeroWorkerAddr, cumulativeAmount: 0n }];
              m.services![0]!.cumulativeAmount = 20_000n;
            },
          },
          {
            name: 'drops a 0n-credited worker (isolated from _workerTailProblem)',
            mutate: (m: SpendingAuthMetadata) => {
              m.workers = [{ worker: workerAddr, cumulativeAmount: 10_000n }];
              m.services![0]!.cumulativeAmount = 20_000n;
            },
          },
          {
            name: 'leaves all counters unchanged (no strict advance)',
            mutate: () => {},
          },
          {
            name: 'exceeds cumulativeAmount in service total sum',
            mutate: (m: SpendingAuthMetadata) => { m.services![0]!.cumulativeAmount = 55_001n; },
          },
        ].map(({ name, mutate }) => ({
          name,
          build: async (chId: string) => {
            const mutated = cloneMeta();
            mutate(mutated);
            return signCloseMeta(chId, sellerReserve, mutated);
          },
        })),
        {
          name: 'carries duplicate serviceId entries in raw ABI metadata',
          build: async (chId: string) => {
            const dup = cloneMeta();
            const encoded = appendWorkerTail(coder.encode(
              ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', SERVICE_TUPLE_V5],
              [
                5n,
                dup.cumulativeInputTokens,
                dup.cumulativeOutputTokens,
                dup.cumulativeRequestCount,
                dup.cumulativeOutputImages,
                dup.cumulativeVideoGenerations,
                dup.cumulativeVideoSeconds,
                dup.cumulativeInputCharacters,
                [
                  { ...dup.services![0]!, cumulativeAmount: 15_000n },
                  { ...dup.services![0]!, cumulativeAmount: 15_000n },
                  dup.services![1]!,
                ],
              ],
            ), dup.workers);
            return signRawCloseBytes(chId, sellerReserve, encoded);
          },
        },
        {
          name: 'downgrades metadata version from v5 to v4 (isolated with zero inputCharacters)',
          baseOverride: (() => {
            const zeroChars = cloneMeta();
            zeroChars.cumulativeInputCharacters = 0n;
            zeroChars.services = zeroChars.services!.map((entry) => ({ ...entry, cumulativeInputCharacters: 0n }));
            return zeroChars;
          })(),
          build: async (chId: string) => {
            const v4 = cloneMeta();
            const encoded = appendWorkerTail(coder.encode(
              ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', SERVICE_TUPLE_V4],
              [
                4n,
                v4.cumulativeInputTokens,
                v4.cumulativeOutputTokens,
                v4.cumulativeRequestCount,
                v4.cumulativeOutputImages,
                v4.cumulativeVideoGenerations,
                v4.cumulativeVideoSeconds,
                [
                  { ...v4.services![0]!, cumulativeAmount: 20_000n },
                  v4.services![1]!,
                ],
              ],
            ), v4.workers);
            return signRawCloseBytes(chId, sellerReserve, encoded);
          },
        },
      ];

      for (let idx = 0; idx < invalidCases.length; idx += 1) {
        const testCase = invalidCases[idx]!;
        const acceptedBase = testCase.baseOverride ?? baseMeta;
        const baseEncoded = encodeMetadata(acceptedBase);
        const baseHash = computeMetadataHash(acceptedBase);
        const sellerKeyHex = (0x50 + idx).toString(16).padStart(2, '0').repeat(32);
        const sellerIdentity = identityFromPrivateKeyHex(sellerKeyHex);
        fixture.sellerPeerId = sellerIdentity.peerId;
        await fixture.newManager({ maxPerRequestUsdc: sellerReserve, maxReserveAmountUsdc: sellerReserve });
        const { sellerStore, seller, chain, sellerMux } = createSeller(
          join(fixture.tempDir, `seller-close-invalid-${idx}`),
          sellerKeyHex,
          fixture.identity.wallet.address,
          sellerReserve,
        );
        try {
          const stored = fixture.store.getChannel(fixture.channelId)!;
          await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
            channelId: fixture.channelId,
            cumulativeAmount: '0',
            metadataHash: computeMetadataHash({ cumulativeInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 0n, services: [] }),
            metadata: encodeMetadata({ cumulativeInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 0n, services: [] }),
            spendingAuthSig: stored.latestReserveAuthSig!,
            reserveSalt: stored.reserveSalt!,
            reserveMaxAmount: sellerReserve.toString(),
            reserveDeadline: stored.latestReserveDeadline!,
          }, sellerMux)).resolves.toBe('reserved');

          seller.recordWorkerAnswer(fixture.channelId, workerAddr);
          seller.recordWorkerAnswer(fixture.channelId, zeroWorkerAddr);
          const baseClose = await signCloseMeta(fixture.channelId, sellerReserve, acceptedBase);
          await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
            channelId: fixture.channelId,
            cumulativeAmount: baseClose.cumulativeAmount!,
            metadataHash: baseClose.metadataHash!,
            metadata: baseClose.metadata!,
            spendingAuthSig: baseClose.spendingAuthSig!,
          }, sellerMux)).resolves.toBe('accepted');

          const badClose = await testCase.build(fixture.channelId);
          const closeResult = await seller.handleCloseChannelRequest(fixture.identity.peerId, badClose, sellerMux);
          expect(closeResult.status, testCase.name).toBe('closed');
          expect(chain.close, testCase.name).toHaveBeenCalledTimes(1);
          const settledMetadataHex = chain.close.mock.calls[0]![3] as string;
          expect(settledMetadataHex, testCase.name).toBe(baseEncoded);
          expect(computeMetadataHash(decodeSpendingAuthMetadata(settledMetadataHex)), testCase.name).toBe(baseHash);
        } finally {
          sellerStore.close();
        }
      }
    }, 15_000);

    it('ignores an older same-amount close signature replayed after a newer service-attribution update', async () => {
      const sellerReserve = 60_000n;
      const sellerKeyHex = '32'.repeat(32);
      const sellerIdentity = identityFromPrivateKeyHex(sellerKeyHex);
      fixture.sellerPeerId = sellerIdentity.peerId;
      await fixture.newManager({ maxPerRequestUsdc: sellerReserve, maxReserveAmountUsdc: sellerReserve });
      const { sellerStore, seller, chain, sellerMux } = createSeller(
        join(fixture.tempDir, 'seller-close-replay'),
        sellerKeyHex,
        fixture.identity.wallet.address,
        sellerReserve,
      );
      try {
        const stored = fixture.store.getChannel(fixture.channelId)!;
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
          channelId: fixture.channelId,
          cumulativeAmount: '0',
          metadataHash: computeMetadataHash({ cumulativeInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 0n, services: [] }),
          metadata: encodeMetadata({ cumulativeInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 0n, services: [] }),
          spendingAuthSig: stored.latestReserveAuthSig!,
          reserveSalt: stored.reserveSalt!,
          reserveMaxAmount: sellerReserve.toString(),
          reserveDeadline: stored.latestReserveDeadline!,
        }, sellerMux)).resolves.toBe('reserved');

        const makeServiceMeta = (modelBAmount: bigint): SpendingAuthMetadata => ({
          cumulativeInputTokens: 30n,
          cumulativeOutputTokens: 10n,
          cumulativeRequestCount: 2n,
          services: [
            {
              serviceId: getServiceMetadataId('model-a'),
              cumulativeAmount: 10_000n,
              cumulativeInputTokens: 10n,
              cumulativeCachedInputTokens: 0n,
              cumulativeOutputTokens: 5n,
              cumulativeRequestCount: 1n,
              cumulativeOutputImages: 0n,
            },
            {
              serviceId: getServiceMetadataId('model-b'),
              cumulativeAmount: modelBAmount,
              cumulativeInputTokens: 20n,
              cumulativeCachedInputTokens: 0n,
              cumulativeOutputTokens: 5n,
              cumulativeRequestCount: 1n,
              cumulativeOutputImages: 0n,
            },
          ],
        });

        const olderClose = await signCloseMeta(fixture.channelId, sellerReserve, makeServiceMeta(5_000n));
        const newerClose = await signCloseMeta(fixture.channelId, sellerReserve, makeServiceMeta(25_000n));

        // Seller already accepted the newer same-amount auth (25,000 for model-b).
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
          channelId: fixture.channelId,
          cumulativeAmount: newerClose.cumulativeAmount!,
          metadataHash: newerClose.metadataHash!,
          metadata: newerClose.metadata!,
          spendingAuthSig: newerClose.spendingAuthSig!,
        }, sellerMux)).resolves.toBe('accepted');

        // Replaying the older same-amount signature at close must NOT downgrade model-b back to 5,000.
        const closeResult = await seller.handleCloseChannelRequest(fixture.identity.peerId, olderClose, sellerMux);
        expect(closeResult.status).toBe('closed');
        expect(chain.close).toHaveBeenCalledTimes(1);
        const settledMetadataHex = chain.close.mock.calls[0]![3] as string;
        const settledServices = new Map(
          decodeSpendingAuthMetadata(settledMetadataHex).services.map((entry) => [entry.serviceId, entry.cumulativeAmount]),
        );
        expect(settledServices.get(getServiceMetadataId('model-b'))).toBe(25_000n);
      } finally {
        sellerStore.close();
      }
    });

    it('records new service attribution on-chain on an unsettled same-amount close, and keeps earlier on-chain attribution when already settled', async () => {
      const sellerReserve = 100_000n;
      const signedHeadroom = 60_000n;
      const runScenario = async (alreadySettled: boolean, suffix: string) => {
        const sellerIdentity = identityFromPrivateKeyHex(alreadySettled ? '3c'.repeat(32) : '3b'.repeat(32));
        fixture.sellerPeerId = sellerIdentity.peerId;
        await fixture.newManager({ maxPerRequestUsdc: signedHeadroom, maxReserveAmountUsdc: sellerReserve });
        const { sellerStore, seller, chain, sellerMux } = createSeller(
          join(fixture.tempDir, `seller-settled-boundary-${suffix}`),
          alreadySettled ? '3c'.repeat(32) : '3b'.repeat(32),
          fixture.identity.wallet.address,
          sellerReserve,
        );
        try {
          const stored = fixture.store.getChannel(fixture.channelId)!;
          const emptyMeta: SpendingAuthMetadata = {
            cumulativeInputTokens: 0n,
            cumulativeOutputTokens: 0n,
            cumulativeRequestCount: 0n,
            services: [],
          };
          await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
            channelId: fixture.channelId,
            cumulativeAmount: '0',
            metadataHash: computeMetadataHash(emptyMeta),
            metadata: encodeMetadata(emptyMeta),
            spendingAuthSig: stored.latestReserveAuthSig!,
            reserveSalt: stored.reserveSalt!,
            reserveMaxAmount: sellerReserve.toString(),
            reserveDeadline: stored.latestReserveDeadline!,
          }, sellerMux)).resolves.toBe('reserved');

          // Buyer signs 60,000 headroom-only auth (empty services) and seller accepts it.
          await sellerPrompt(signedHeadroom, 0n);
          const originalAuth = lastNonReserveSpendingAuth();
          await expect(seller.handleSpendingAuth(fixture.identity.peerId, originalAuth, sellerMux)).resolves.toBe('accepted');

          if (alreadySettled) {
            // Simulate an idle on-chain settle() of the 60,000 headroom before deferred attribution is closed.
            await seller.channelsClient.settle(
              sellerIdentity.wallet,
              fixture.channelId,
              signedHeadroom,
              originalAuth.metadata,
              originalAuth.spendingAuthSig,
            );
            expect((await seller.channelsClient.getSession(fixture.channelId)).settled).toBe(signedHeadroom);
            expect((await seller.channelsClient.getSession(fixture.channelId)).metadataHash.toLowerCase())
              .toBe(originalAuth.metadataHash.toLowerCase());
          }

          // Defer two services inside the 60,000 headroom without advancing signed cumulative.
          fixture.manager.trackRequestService(`sb-r1-${suffix}`, 'model-a');
          deliver(`sb-r1-${suffix}`, 20_000n, 'model-a');
          await fixture.sellerClaims(`sb-r1-${suffix}`, 20_000n, 20_000n, undefined, 20_000n);
          fixture.manager.trackRequestService(`sb-r2-${suffix}`, 'model-b');
          deliver(`sb-r2-${suffix}`, 15_000n, 'model-b');
          await fixture.sellerClaims(`sb-r2-${suffix}`, 15_000n, 15_000n, undefined, 35_000n);

          const closeReq = await fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId);
          expect(closeReq.cumulativeAmount).toBe(signedHeadroom.toString());
          const closeResult = await seller.handleCloseChannelRequest(fixture.identity.peerId, closeReq, sellerMux);
          expect(closeResult.status).toBe('closed');
          expect(closeResult.finalAmount).toBe(signedHeadroom.toString());
          expect(chain.chain.get(fixture.channelId)?.settled).toBe(signedHeadroom);
          expect(chain.chain.get(fixture.channelId)?.status).toBe(2);

          const onChainAfter = await seller.channelsClient.getSession(fixture.channelId);
          if (alreadySettled) {
            // AntseedChannels.sol:295 skips _settleSpend when finalAmount == channel.settled,
            // so on-chain attribution stays at the earlier settled hash while buyer retains local attribution.
            expect(onChainAfter.metadataHash.toLowerCase()).toBe(originalAuth.metadataHash.toLowerCase());
          } else {
            // Unsettled headroom (finalAmount > channel.settled) runs _settleSpend and records the new attribution on-chain.
            expect(onChainAfter.metadataHash.toLowerCase()).toBe(closeReq.metadataHash!.toLowerCase());
          }
          // Buyer local store retains the updated service attribution in both cases.
          expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-a'))?.amount).toBe(20_000n);
          expect(storedServiceMap(fixture.channelId).get(getServiceMetadataId('model-b'))?.amount).toBe(15_000n);
        } finally {
          sellerStore.close();
        }
      };

      await runScenario(false, 'unsettled');
      await runScenario(true, 'settled');
    });

    it('preserves pending request, token, and unit usage counters alongside deferred spend across restart and close without double-counting', async () => {
      const sellerReserve = 60_000n;
      const sellerIdentity = identityFromPrivateKeyHex('3d'.repeat(32));
      fixture.sellerPeerId = sellerIdentity.peerId;
      await fixture.newManager({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: sellerReserve });
      const { sellerStore, seller, chain, sellerMux } = createSeller(
        join(fixture.tempDir, 'seller-usage-restart-close'),
        '3d'.repeat(32),
        fixture.identity.wallet.address,
        sellerReserve,
      );
      try {
        const stored = fixture.store.getChannel(fixture.channelId)!;
        const emptyMeta: SpendingAuthMetadata = {
          cumulativeInputTokens: 0n,
          cumulativeOutputTokens: 0n,
          cumulativeRequestCount: 0n,
          services: [],
        };
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
          channelId: fixture.channelId,
          cumulativeAmount: '0',
          metadataHash: computeMetadataHash(emptyMeta),
          metadata: encodeMetadata(emptyMeta),
          spendingAuthSig: stored.latestReserveAuthSig!,
          reserveSalt: stored.reserveSalt!,
          reserveMaxAmount: sellerReserve.toString(),
          reserveDeadline: stored.latestReserveDeadline!,
        }, sellerMux)).resolves.toBe('reserved');

        // Pre-sign 60,000 headroom with zero usage and empty services.
        await sellerPrompt(60_000n, 0n);
        const originalAuth = lastNonReserveSpendingAuth();
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, originalAuth, sellerMux)).resolves.toBe('accepted');

        // Response 1 inside headroom: token response with input (15,000), cached (5,000), output (5,000) -> 20,000 cost.
        fixture.manager.trackRequestService('usage-r1', 'model-tok');
        fixture.manager.recordDeliveredResponse(fixture.sellerPeerId, 'usage-r1', {
          costUsdc: 20_000n,
          service: 'model-tok',
          usage: { inputTokens: 15_000n, cachedInputTokens: 5_000n, outputTokens: 5_000n },
        });
        await fixture.manager.handleNeedAuth(fixture.sellerPeerId, {
          channelId: fixture.channelId,
          requestId: 'usage-r1',
          lastRequestCost: '20000',
          inputTokens: '15000',
          cachedInputTokens: '5000',
          freshInputTokens: '10000',
          outputTokens: '5000',
          requiredCumulativeAmount: '20000',
          currentAcceptedCumulative: '60000',
          deposit: sellerReserve.toString(),
        }, fixture.mux);

        // Response 2 inside headroom: unit response with output_images (2) + input_characters (40) -> 15,000 cost.
        fixture.manager.trackRequestService('usage-r2', 'model-unit');
        fixture.manager.recordDeliveredResponse(fixture.sellerPeerId, 'usage-r2', {
          costUsdc: 15_000n,
          service: 'model-unit',
          usage: {
            inputTokens: 100n,
            cachedInputTokens: 0n,
            outputTokens: 0n,
            unitUsage: { units: { output_images: 2, input_characters: 40 } },
          },
        });
        await fixture.manager.handleNeedAuth(fixture.sellerPeerId, {
          channelId: fixture.channelId,
          requestId: 'usage-r2',
          lastRequestCost: '15000',
          inputTokens: '15000',
          freshInputTokens: '15000',
          cachedInputTokens: '0',
          outputTokens: '0',
          requiredCumulativeAmount: '35000',
          currentAcceptedCumulative: '60000',
          deposit: sellerReserve.toString(),
        }, fixture.mux);

        expect(signed()).toBe(60_000n);
        expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).not.toBeNull();

        // Restart buyer (SQLite reload), build close auth, and close through real SellerPaymentManager.
        fixture.store.close();
        fixture.store = new ChannelStore(fixture.tempDir);
        fixture.reserve = sellerReserve;
        fixture.manager = fixture.createManager({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: sellerReserve });
        vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: sellerReserve }));
        fixture.manager.setChannelDepositReader(async () => sellerReserve);
        await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, sellerReserve);

        const closeReq = await fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId);
        expect(closeReq.cumulativeAmount).toBe('60000');
        expect(fixture.store.getChannel(fixture.channelId)?.deferredServiceAttribution ?? null).toBeNull();

        const closeResult = await seller.handleCloseChannelRequest(fixture.identity.peerId, closeReq, sellerMux);
        expect(closeResult.status).toBe('closed');
        const settledMeta = decodeSpendingAuthMetadata(chain.close.mock.calls[0]![3] as string);
        const expectedImageTokens = 2n * OUTPUT_IMAGE_TOKEN_EQUIVALENT;
        expect(settledMeta.cumulativeRequestCount).toBe(2n);
        expect(settledMeta.cumulativeInputTokens).toBe(15_100n);
        expect(settledMeta.cumulativeOutputTokens).toBe(5_000n + expectedImageTokens);
        expect(settledMeta.cumulativeOutputImages).toBe(2n);
        expect(settledMeta.cumulativeInputCharacters).toBe(40n);
        const byId = new Map(settledMeta.services.map((entry) => [entry.serviceId, entry]));
        expect(byId.get(getServiceMetadataId('model-tok'))).toMatchObject({
          cumulativeAmount: 20_000n,
          cumulativeRequestCount: 1n,
          cumulativeInputTokens: 15_000n,
          cumulativeCachedInputTokens: 5_000n,
          cumulativeOutputTokens: 5_000n,
        });
        expect(byId.get(getServiceMetadataId('model-unit'))).toMatchObject({
          cumulativeAmount: 15_000n,
          cumulativeRequestCount: 1n,
          cumulativeInputTokens: 100n,
          cumulativeOutputTokens: expectedImageTokens,
          cumulativeOutputImages: 2n,
          cumulativeInputCharacters: 40n,
        });

        // No double-counting when signPerRequestAuth runs without restart after a headroom-deferred NeedAuth.
        await openTightChannel({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: sellerReserve });
        await sellerPrompt(60_000n, 0n);
        fixture.manager.trackRequestService('nodup-r1', 'model-tok');
        fixture.manager.recordDeliveredResponse(fixture.sellerPeerId, 'nodup-r1', {
          costUsdc: 20_000n,
          service: 'model-tok',
          usage: { inputTokens: 15_000n, cachedInputTokens: 5_000n, outputTokens: 5_000n },
        });
        await fixture.manager.handleNeedAuth(fixture.sellerPeerId, {
          channelId: fixture.channelId,
          requestId: 'nodup-r1',
          lastRequestCost: '20000',
          inputTokens: '15000',
          cachedInputTokens: '5000',
          freshInputTokens: '10000',
          outputTokens: '5000',
          requiredCumulativeAmount: '20000',
          currentAcceptedCumulative: '60000',
          deposit: sellerReserve.toString(),
        }, fixture.mux);
        const { payload: perReqPayload } = await fixture.manager.signPerRequestAuth(fixture.sellerPeerId, {
          requestId: 'nodup-r1',
          inputBytes: new Uint8Array(),
          outputBytes: new Uint8Array(),
          reportedInputTokens: 15_000n,
          reportedCachedInputTokens: 5_000n,
          reportedOutputTokens: 5_000n,
          sellerClaimedCost: 20_000n,
          service: 'model-tok',
        });
        const noDupMeta = decodeSpendingAuthMetadata(perReqPayload.metadata);
        expect(noDupMeta.cumulativeRequestCount).toBe(1n);
        expect(noDupMeta.cumulativeInputTokens).toBe(15_000n);
        expect(noDupMeta.cumulativeOutputTokens).toBe(5_000n);
        expect(noDupMeta.services[0]).toMatchObject({
          serviceId: getServiceMetadataId('model-tok'),
          cumulativeAmount: 20_000n,
          cumulativeRequestCount: 1n,
          cumulativeInputTokens: 15_000n,
          cumulativeCachedInputTokens: 5_000n,
          cumulativeOutputTokens: 5_000n,
        });
      } finally {
        sellerStore.close();
      }
    });

    it('accepts legacy 32-explicit-service fold into OTHER_SERVICES_METADATA_ID at same-amount close and rejects unaccounted drops', async () => {
      const sellerReserve = 60_000n;
      const legacyServices: SpendingAuthServiceMetadata[] = Array.from({ length: MAX_METADATA_SERVICES }, (_, i) => ({
        serviceId: getServiceMetadataId(`legacy-svc-${String(i).padStart(2, '0')}`),
        // Give each service distinct positive values across all 9 counters (largest first so index 31 folds).
        cumulativeAmount: BigInt(1_500 - i * 20),
        cumulativeInputTokens: BigInt(100 + i),
        cumulativeCachedInputTokens: BigInt(10 + i),
        cumulativeOutputTokens: BigInt(50 + i),
        cumulativeRequestCount: 1n,
        cumulativeOutputImages: BigInt(i % 3 + 1),
        cumulativeVideoGenerations: BigInt(i % 2),
        cumulativeVideoSeconds: BigInt((i % 2) * 5),
        cumulativeInputCharacters: BigInt(20 + i),
      }));
      const legacyMeta: SpendingAuthMetadata = {
        cumulativeInputTokens: legacyServices.reduce((s, e) => s + e.cumulativeInputTokens, 0n),
        cumulativeOutputTokens: legacyServices.reduce((s, e) => s + e.cumulativeOutputTokens, 0n),
        cumulativeRequestCount: BigInt(MAX_METADATA_SERVICES),
        cumulativeOutputImages: legacyServices.reduce((s, e) => s + (e.cumulativeOutputImages ?? 0n), 0n),
        cumulativeVideoGenerations: legacyServices.reduce((s, e) => s + (e.cumulativeVideoGenerations ?? 0n), 0n),
        cumulativeVideoSeconds: legacyServices.reduce((s, e) => s + (e.cumulativeVideoSeconds ?? 0n), 0n),
        cumulativeInputCharacters: legacyServices.reduce((s, e) => s + (e.cumulativeInputCharacters ?? 0n), 0n),
        services: legacyServices,
      };
      // Sanity check: 32 explicit services, no OTHER, total < 60,000.
      expect(legacyMeta.services).toHaveLength(MAX_METADATA_SERVICES);
      expect(legacyMeta.services!.some((e) => e.serviceId === OTHER_SERVICES_METADATA_ID)).toBe(false);

      const openAndAcceptLegacy = async (suffix: string, keyByte: string) => {
        const sellerIdentity = identityFromPrivateKeyHex(keyByte.repeat(32));
        fixture.sellerPeerId = sellerIdentity.peerId;
        await fixture.newManager({ maxPerRequestUsdc: sellerReserve, maxReserveAmountUsdc: sellerReserve });
        const { sellerStore, seller, chain, sellerMux } = createSeller(
          join(fixture.tempDir, `seller-legacy32-${suffix}`),
          keyByte.repeat(32),
          fixture.identity.wallet.address,
          sellerReserve,
        );
        const stored = fixture.store.getChannel(fixture.channelId)!;
        const emptyMeta: SpendingAuthMetadata = {
          cumulativeInputTokens: 0n,
          cumulativeOutputTokens: 0n,
          cumulativeRequestCount: 0n,
          services: [],
        };
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
          channelId: fixture.channelId,
          cumulativeAmount: '0',
          metadataHash: computeMetadataHash(emptyMeta),
          metadata: encodeMetadata(emptyMeta),
          spendingAuthSig: stored.latestReserveAuthSig!,
          reserveSalt: stored.reserveSalt!,
          reserveMaxAmount: sellerReserve.toString(),
          reserveDeadline: stored.latestReserveDeadline!,
        }, sellerMux)).resolves.toBe('reserved');

        const legacyAuth = await signCloseMeta(fixture.channelId, sellerReserve, legacyMeta);
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
          channelId: fixture.channelId,
          cumulativeAmount: legacyAuth.cumulativeAmount!,
          metadataHash: legacyAuth.metadataHash!,
          metadata: legacyAuth.metadata!,
          spendingAuthSig: legacyAuth.spendingAuthSig!,
        }, sellerMux)).resolves.toBe('accepted');
        return { sellerStore, seller, chain, sellerMux, legacyAuth };
      };

      // Positive case: draining +5,000 deferred overflow via withOtherServicesAmount folds the 32nd service into OTHER.
      const foldedMeta = withOtherServicesAmount(legacyMeta, 5_000n);
      expect(foldedMeta.services).toHaveLength(MAX_METADATA_SERVICES);
      const foldedOther = foldedMeta.services!.find((e) => e.serviceId === OTHER_SERVICES_METADATA_ID)!;
      expect(foldedOther).toBeDefined();
      const pos = await openAndAcceptLegacy('accept', '3e');
      try {
        const closeReq = await signCloseMeta(fixture.channelId, sellerReserve, foldedMeta);
        const closeResult = await pos.seller.handleCloseChannelRequest(fixture.identity.peerId, closeReq, pos.sellerMux);
        expect(closeResult.status).toBe('closed');
        const settledMeta = decodeSpendingAuthMetadata(pos.chain.close.mock.calls[0]![3] as string);
        expect(settledMeta.services).toHaveLength(MAX_METADATA_SERVICES);
        const settledOther = settledMeta.services.find((e) => e.serviceId === OTHER_SERVICES_METADATA_ID);
        expect(settledOther?.cumulativeAmount).toBe(foldedOther.cumulativeAmount);
        expect(settledOther?.cumulativeRequestCount).toBe(foldedOther.cumulativeRequestCount);
        expect(settledOther?.cumulativeInputTokens).toBe(foldedOther.cumulativeInputTokens);
        expect(settledOther?.cumulativeInputCharacters).toBe(foldedOther.cumulativeInputCharacters);
      } finally {
        pos.sellerStore.close();
      }

      // Negative control 1: dropped 32nd service's non-amount counters are NOT folded into OTHER -> rejected (keeps legacy metadata).
      const negMissingCounters: SpendingAuthMetadata = {
        ...foldedMeta,
        services: foldedMeta.services!.map((entry) =>
          entry.serviceId === OTHER_SERVICES_METADATA_ID
            ? { ...entry, cumulativeInputTokens: entry.cumulativeInputTokens - 1n }
            : { ...entry },
        ),
      };
      const neg1 = await openAndAcceptLegacy('reject-missing-counters', '3f');
      try {
        const badClose = await signCloseMeta(fixture.channelId, sellerReserve, negMissingCounters);
        const closeResult = await neg1.seller.handleCloseChannelRequest(fixture.identity.peerId, badClose, neg1.sellerMux);
        expect(closeResult.status).toBe('closed');
        const settledMeta = decodeSpendingAuthMetadata(neg1.chain.close.mock.calls[0]![3] as string);
        expect(settledMeta.services.some((e) => e.serviceId === OTHER_SERVICES_METADATA_ID)).toBe(false);
        expect(settledMeta.services).toHaveLength(MAX_METADATA_SERVICES);
      } finally {
        neg1.sellerStore.close();
      }

      // Negative control 2: folded into OTHER with 0n net new spend (no strict advance) -> rejected.
      const negNoAdvance: SpendingAuthMetadata = {
        ...foldedMeta,
        services: foldedMeta.services!.map((entry) =>
          entry.serviceId === OTHER_SERVICES_METADATA_ID
            ? { ...entry, cumulativeAmount: entry.cumulativeAmount - 5_000n }
            : { ...entry },
        ),
      };
      const neg2 = await openAndAcceptLegacy('reject-no-advance', '40');
      try {
        const badClose = await signCloseMeta(fixture.channelId, sellerReserve, negNoAdvance);
        const closeResult = await neg2.seller.handleCloseChannelRequest(fixture.identity.peerId, badClose, neg2.sellerMux);
        expect(closeResult.status).toBe('closed');
        const settledMeta = decodeSpendingAuthMetadata(neg2.chain.close.mock.calls[0]![3] as string);
        expect(settledMeta.services.some((e) => e.serviceId === OTHER_SERVICES_METADATA_ID)).toBe(false);
      } finally {
        neg2.sellerStore.close();
      }

      // Negative control 3: non-legacy metadata (< 32 explicit services) must NEVER drop an explicit entry into OTHER.
      const smallServices = legacyServices.slice(0, 2);
      const smallMeta: SpendingAuthMetadata = {
        cumulativeInputTokens: smallServices.reduce((s, e) => s + e.cumulativeInputTokens, 0n),
        cumulativeOutputTokens: smallServices.reduce((s, e) => s + e.cumulativeOutputTokens, 0n),
        cumulativeRequestCount: 2n,
        cumulativeOutputImages: smallServices.reduce((s, e) => s + (e.cumulativeOutputImages ?? 0n), 0n),
        cumulativeVideoGenerations: smallServices.reduce((s, e) => s + (e.cumulativeVideoGenerations ?? 0n), 0n),
        cumulativeVideoSeconds: smallServices.reduce((s, e) => s + (e.cumulativeVideoSeconds ?? 0n), 0n),
        cumulativeInputCharacters: smallServices.reduce((s, e) => s + (e.cumulativeInputCharacters ?? 0n), 0n),
        services: smallServices,
      };
      const sellerIdentity3 = identityFromPrivateKeyHex('41'.repeat(32));
      fixture.sellerPeerId = sellerIdentity3.peerId;
      await fixture.newManager({ maxPerRequestUsdc: sellerReserve, maxReserveAmountUsdc: sellerReserve });
      const neg3 = createSeller(
        join(fixture.tempDir, 'seller-legacy32-reject-non-legacy'),
        '41'.repeat(32),
        fixture.identity.wallet.address,
        sellerReserve,
      );
      try {
        const stored3 = fixture.store.getChannel(fixture.channelId)!;
        const emptyMeta3: SpendingAuthMetadata = {
          cumulativeInputTokens: 0n,
          cumulativeOutputTokens: 0n,
          cumulativeRequestCount: 0n,
          services: [],
        };
        await expect(neg3.seller.handleSpendingAuth(fixture.identity.peerId, {
          channelId: fixture.channelId,
          cumulativeAmount: '0',
          metadataHash: computeMetadataHash(emptyMeta3),
          metadata: encodeMetadata(emptyMeta3),
          spendingAuthSig: stored3.latestReserveAuthSig!,
          reserveSalt: stored3.reserveSalt!,
          reserveMaxAmount: sellerReserve.toString(),
          reserveDeadline: stored3.latestReserveDeadline!,
        }, neg3.sellerMux)).resolves.toBe('reserved');
        const acceptedSmall = await signCloseMeta(fixture.channelId, sellerReserve, smallMeta);
        await expect(neg3.seller.handleSpendingAuth(fixture.identity.peerId, {
          channelId: fixture.channelId,
          cumulativeAmount: acceptedSmall.cumulativeAmount!,
          metadataHash: acceptedSmall.metadataHash!,
          metadata: acceptedSmall.metadata!,
          spendingAuthSig: acceptedSmall.spendingAuthSig!,
        }, neg3.sellerMux)).resolves.toBe('accepted');

        // Attempt to fold smallServices[1] into OTHER with +5,000 extra spend.
        const badFoldSmall: SpendingAuthMetadata = {
          ...smallMeta,
          services: [
            smallServices[0]!,
            {
              ...smallServices[1]!,
              serviceId: OTHER_SERVICES_METADATA_ID,
              cumulativeAmount: smallServices[1]!.cumulativeAmount + 5_000n,
            },
          ],
        };
        const badCloseSmall = await signCloseMeta(fixture.channelId, sellerReserve, badFoldSmall);
        const closeResult3 = await neg3.seller.handleCloseChannelRequest(fixture.identity.peerId, badCloseSmall, neg3.sellerMux);
        expect(closeResult3.status).toBe('closed');
        const settledMeta3 = decodeSpendingAuthMetadata(neg3.chain.close.mock.calls[0]![3] as string);
        expect(settledMeta3.services.some((e) => e.serviceId === OTHER_SERVICES_METADATA_ID)).toBe(false);
        expect(settledMeta3.services).toHaveLength(2);
      } finally {
        neg3.sellerStore.close();
      }
    });

    it('adopts a reloaded buyer same-amount close auth that advances only zero-priced pendingUsage counters and settles them on-chain', async () => {
      const sellerReserve = 60_000n;
      const sellerKeyHex = '42'.repeat(32);
      const sellerIdentity = identityFromPrivateKeyHex(sellerKeyHex);
      fixture.sellerPeerId = sellerIdentity.peerId;
      const cachedZeroPricing = {
        inputUsdPerMillion: 10,
        cachedInputUsdPerMillion: 0,
        outputUsdPerMillion: 20,
      };
      await fixture.newManager({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: sellerReserve });
      // Replace channel pricing with explicit cachedInputUsdPerMillion: 0 so cached-only usage is validly priced at 0n.
      fixture.manager.retireSession(fixture.sellerPeerId, CHANNEL_STATUS.GHOST);
      fixture.sent.length = 0;
      fixture.channelId = await fixture.manager.authorizeSpending(
        fixture.sellerPeerId,
        fixture.mux,
        10_000n,
        sellerReserve,
        cachedZeroPricing,
        { defaults: cachedZeroPricing, services: { 'cached-zero-model': cachedZeroPricing } },
      );
      await fixture.manager.handleAuthAck(fixture.sellerPeerId, { channelId: fixture.channelId });

      const { sellerStore, seller, chain, sellerMux } = createSeller(
        join(fixture.tempDir, 'seller-usage-only-close'),
        sellerKeyHex,
        fixture.identity.wallet.address,
        sellerReserve,
      );
      try {
        const stored = fixture.store.getChannel(fixture.channelId)!;
        const emptyMeta: SpendingAuthMetadata = {
          cumulativeInputTokens: 0n,
          cumulativeOutputTokens: 0n,
          cumulativeRequestCount: 0n,
          services: [],
        };
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, {
          channelId: fixture.channelId,
          cumulativeAmount: '0',
          metadataHash: computeMetadataHash(emptyMeta),
          metadata: encodeMetadata(emptyMeta),
          spendingAuthSig: stored.latestReserveAuthSig!,
          reserveSalt: stored.reserveSalt!,
          reserveMaxAmount: sellerReserve.toString(),
          reserveDeadline: stored.latestReserveDeadline!,
        }, sellerMux)).resolves.toBe('reserved');

        // Pre-sign 60,000 unsettled headroom with zero usage and empty services.
        await sellerPrompt(60_000n, 0n);
        const originalAuth = lastNonReserveSpendingAuth();
        await expect(seller.handleSpendingAuth(fixture.identity.peerId, originalAuth, sellerMux)).resolves.toBe('accepted');

        // Deliver a completed zero-priced response (cached-only tokens -> costUsdc: 0n, pricedZero: true)
        // where seller sends a positive repricing claim inside headroom -> verifiedCostDelta = 0n (no deferred service spend!),
        // only pendingUsage counters are saved!
        fixture.manager.trackRequestService('zero-usage-r1', 'cached-zero-model');
        fixture.manager.recordDeliveredResponse(fixture.sellerPeerId, 'zero-usage-r1', {
          costUsdc: 0n,
          pricedZero: true,
          service: 'cached-zero-model',
          usage: { inputTokens: 1_000n, cachedInputTokens: 1_000n, outputTokens: 0n },
        });
        await fixture.manager.handleNeedAuth(fixture.sellerPeerId, {
          channelId: fixture.channelId,
          requestId: 'zero-usage-r1',
          lastRequestCost: '5000',
          inputTokens: '1000',
          cachedInputTokens: '1000',
          freshInputTokens: '0',
          outputTokens: '0',
          requiredCumulativeAmount: '5000',
          currentAcceptedCumulative: '60000',
          deposit: sellerReserve.toString(),
        }, fixture.mux);
        expect(signed()).toBe(60_000n);
        const rawCheckpoint = JSON.parse(fixture.store.getChannel(fixture.channelId)!.deferredServiceAttribution!) as {
          entries: unknown[];
          pendingUsage?: unknown[];
        };
        expect(rawCheckpoint.entries).toEqual([]);
        expect(rawCheckpoint.pendingUsage).toHaveLength(1);

        // Reload buyer from SQLite and build same-amount close authorization draining only pendingUsage.
        fixture.store.close();
        fixture.store = new ChannelStore(fixture.tempDir);
        fixture.reserve = sellerReserve;
        fixture.manager = fixture.createManager({ maxPerRequestUsdc: 60_000n, maxReserveAmountUsdc: sellerReserve });
        vi.spyOn(fixture.manager, 'getBalance').mockImplementation(async () => ({ available: 1_000_000n, reserved: sellerReserve }));
        fixture.manager.setChannelDepositReader(async () => sellerReserve);
        await fixture.manager.reconcileReserveAmount(fixture.sellerPeerId, sellerReserve);

        const closeReq = await fixture.manager.buildCloseChannelRequest(fixture.sellerPeerId);
        expect(closeReq.cumulativeAmount).toBe('60000');

        const closeResult = await seller.handleCloseChannelRequest(fixture.identity.peerId, closeReq, sellerMux);
        expect(closeResult.status).toBe('closed');
        const settledMeta = decodeSpendingAuthMetadata(chain.close.mock.calls[0]![3] as string);
        expect(settledMeta.cumulativeRequestCount).toBe(1n);
        expect(settledMeta.cumulativeInputTokens).toBe(1_000n);
        const svc = settledMeta.services.find((s) => s.serviceId === getServiceMetadataId('cached-zero-model'));
        expect(svc).toMatchObject({
          cumulativeAmount: 0n,
          cumulativeRequestCount: 1n,
          cumulativeInputTokens: 1_000n,
          cumulativeCachedInputTokens: 1_000n,
          cumulativeOutputTokens: 0n,
        });
        const onChainAfter = await seller.channelsClient.getSession(fixture.channelId);
        expect(onChainAfter.metadataHash.toLowerCase()).toBe(closeReq.metadataHash!.toLowerCase());
      } finally {
        sellerStore.close();
      }
    });

    it('leaves settled amount, metadataHash, and deposit unchanged when fakeChannelChain topUp rejects below threshold', async () => {
      const sellerReserve = 100_000n;
      const sellerKeyHex = '43'.repeat(32);
      const sellerIdentity = identityFromPrivateKeyHex(sellerKeyHex);
      const { sellerStore, seller, chain } = createSeller(
        join(fixture.tempDir, 'fake-topup-revert'),
        sellerKeyHex,
        fixture.identity.wallet.address,
        sellerReserve,
      );
      try {
        const salt = '0x' + '11'.repeat(32);
        await seller.channelsClient.reserve(
          sellerIdentity.wallet,
          fixture.identity.wallet.address,
          salt,
          sellerReserve,
          BigInt(Math.floor(Date.now() / 1000) + 3600),
          '0x00',
        );
        const [chId] = [...chain.chain.keys()];
        const before = await seller.channelsClient.getSession(chId!);
        expect(before.settled).toBe(0n);
        expect(before.deposit).toBe(sellerReserve);
        const beforeHash = before.metadataHash;

        // 50,000 is above previous settled (0) but below 85% threshold (85,000) -> topUp must reject atomically.
        const rejectedMeta = encodeMetadata({
          cumulativeInputTokens: 500n,
          cumulativeOutputTokens: 100n,
          cumulativeRequestCount: 1n,
          services: [],
        });
        await expect(
          seller.channelsClient.topUp(
            sellerIdentity.wallet,
            chId!,
            50_000n,
            rejectedMeta,
            '0x00',
            200_000n,
            BigInt(Math.floor(Date.now() / 1000) + 3600),
            '0x00',
          ),
        ).rejects.toThrow(/TopUpThresholdNotMet/);

        const after = await seller.channelsClient.getSession(chId!);
        expect(after.settled).toBe(0n);
        expect(after.metadataHash).toBe(beforeHash);
        expect(after.deposit).toBe(sellerReserve);

        // An advancing settlement with empty metadata (`0x`) records keccak256('0x'), matching AntseedChannels.sol,
        // while an unsettled channel retains the zero hash.
        await seller.channelsClient.settle(
          sellerIdentity.wallet,
          chId!,
          10_000n,
          '0x',
          '0x00',
        );
        const afterEmptySettle = await seller.channelsClient.getSession(chId!);
        expect(afterEmptySettle.settled).toBe(10_000n);
        expect(afterEmptySettle.metadataHash).toBe(keccak256('0x'));
        expect(afterEmptySettle.metadataHash).not.toBe(beforeHash);
      } finally {
        sellerStore.close();
      }
    });
  });
});
