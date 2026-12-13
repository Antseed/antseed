import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { ChannelStore, CHANNEL_STATUS } from '../src/payments/channel-store.js';
import { estimateCostFromBytes } from '../src/payments/pricing.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { identityFromPrivateKeyHex, type Identity } from '../src/p2p/identity.js';
import { toPeerId, type PeerInfo } from '../src/types/peer.js';
import { BuyerRequestHandler, captureUnitBillingContext, computeCostUsdc, isRequestFreeByPrice, usageForBilling, type ServicePricing } from '@antseed/buyer-core';
import { evaluateUnitBilling, maxAcceptableClaim, type UnitBillingModelV1 } from '@antseed/protocol/billing';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { computeOneOffChannelPlan, type CloseChannelRequestPayload, type NeedAuthPayload, type PaymentRequiredPayload, type SpendingAuthPayload } from '@antseed/protocol/messages';
import { encodePaymentRequired } from '@antseed/protocol/payment-codec';
import { decodeSpendingAuthMetadata, getServiceMetadataId } from '@antseed/protocol/signatures';
import { decodeMetadata, encodeMetadata } from '../src/discovery/metadata-codec.js';
import { METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { ResourceOwnershipStore } from '../src/resources/resource-ownership-store.js';
import { fakeChannelChain } from './helpers/fake-channel-chain.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { decodeHttpResponse, encodeHttpRequest } from '../src/proxy/request-codec.js';
import { MessageType } from '../src/types/protocol.js';
import { VerificationMux } from '../src/verification/index.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import { connectionPair, wireFrames } from './helpers/framed-connection.js';
import {
  CLAIMED_COST_PRICING as PRICING,
  CLAIMED_COST_RESERVE as RESERVE,
  CLAIMED_COST_WINDOW as WINDOW,
  claimedCostPeerId as peerId,
  createClaimedCostManager,
  deliverClaimedCostResponse,
  openClaimedCostSession,
  sendClaimedCostNeedAuth,
} from './helpers/buyer-claimed-cost-fixture.js';

/** The buyer's own cost of each response, from the usage in the response body ($0.10). */
const OWN_COST = 100_000n;
/** What a cheating seller claims for it: just under 1.4x the buyer's own cost. */
const INFLATED = 139_000n;
/**
 * The rounding allowance on a positive cost: `1 + ceil(cost / 2^23)` base
 * units, which is 2 for any cost up to 2^23 base units. (A priced part that
 * rounds to zero on the buyer keeps one base unit instead.)
 */
const ROUNDING = 2n;

/**
 * How far a seller's claimed cost is believed. A response whose body carried
 * usage is priced by the buyer from that usage, and the seller prices the same
 * usage with the same function: an honest seller claims the buyer's cost, or
 * a little above it from 32-bit float price rounding, and nothing above the
 * rounding allowance counts as verified. A response with no usage in its body is priced by
 * the same estimate a current seller bills by, from the same request and
 * answer, and is held to the same limit on a NeedAuth. Only signPerRequestAuth
 * called with no token counts at all, which counts raw bytes, keeps the wider
 * 1.4x fallback tolerance.
 */
describe('BuyerPaymentManager: claimed cost against the buyer\'s own cost', () => {
  let tempDir: string;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let sent: SpendingAuthPayload[];
  let mux: PaymentMux;
  let sellerPeerId: string;
  let channelId: string;
  let identity: Identity;
  /** The channel's reserve: RESERVE unless a test opens a larger one. */
  let reserve: bigint;

  const createManager = (overrides: Partial<BuyerPaymentConfig> = {}): BuyerPaymentManager =>
    createClaimedCostManager(identity, store, tempDir, overrides);

  const newManager = async (overrides: Partial<BuyerPaymentConfig> = {}): Promise<void> => {
    const opened = await openClaimedCostSession({
      store,
      dataDir: tempDir,
      sellerPeerId,
      mux,
      sent,
      overrides,
    });
    identity = opened.identity;
    manager = opened.manager;
    channelId = opened.channelId;
    reserve = opened.reserve;
  };

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'buyer-needauth-claimed-cost-'));
    store = new ChannelStore(tempDir);
    sent = [];
    mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;
    sellerPeerId = peerId('example-seller');
    await newManager();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const signed = (): bigint => manager.getCumulativeAmount(sellerPeerId);

  /** The buyer sent a paid request and priced its response at `cost` from the usage in its body. */
  const deliver = (requestId: string, cost: bigint, service = 'example-model'): void => {
    deliverClaimedCostResponse(manager, sellerPeerId, requestId, cost, service);
  };

  /**
   * The seller's post-response NeedAuth: `cost` for `requestId`, with token
   * fields for `tokens` input tokens and, when given, its unit usage report.
   */
  const sellerClaims = (
    requestId: string,
    cost: bigint,
    tokens: bigint = cost,
    billingUsage?: NeedAuthPayload['billingUsage'],
    requiredCumulative: bigint = signed() + cost,
  ): Promise<void> => sendClaimedCostNeedAuth({
    manager,
    sellerPeerId,
    channelId,
    reserve,
    mux,
    requestId,
    cost,
    tokens,
    billingUsage,
    requiredCumulative,
  });

  describe('a response whose body carried usage', () => {
    it('counts only the buyer\'s own cost of the response, not a claim 1.39x above it', async () => {
      deliver('r1', OWN_COST);
      await sellerClaims('r1', INFLATED);
      expect(
        manager.getVerifiedCost(sellerPeerId),
        'verified cost includes the part of the claim above the buyer\'s own cost',
      ).toBe(OWN_COST + ROUNDING);
    });

    it('over a channel, verifies no more than the buyer\'s own costs and signs no more than one overdraft window above them', async () => {
      const requests = 5n;
      for (let i = 0; i < Number(requests); i += 1) {
        deliver(`r${i}`, OWN_COST);
        await sellerClaims(`r${i}`, INFLATED);
      }
      const owed = requests * (OWN_COST + ROUNDING);
      expect.soft(
        manager.getVerifiedCost(sellerPeerId),
        'verified cost grew by the seller\'s inflated claims',
      ).toBeLessThanOrEqual(owed);
      expect.soft(
        signed(),
        'the buyer signed more than its own costs plus the overdraft window',
      ).toBeLessThanOrEqual(owed + WINDOW);
    });

    it('an honest claim of exactly the buyer\'s cost is counted and signed in full', async () => {
      deliver('honest', OWN_COST);
      await sellerClaims('honest', OWN_COST);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST);
      expect(signed()).toBe(OWN_COST);
    });

    it('counts and signs a claim at the rounding allowance above the buyer\'s cost, without a warning: announced prices are 32-bit floats', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      deliver('rounded', OWN_COST);
      await sellerClaims('rounded', OWN_COST + ROUNDING, OWN_COST);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(OWN_COST + ROUNDING);
      expect(warn).not.toHaveBeenCalled();
    });

    it('with costToleranceMultiplier set to 1.4, counts and signs a NeedAuth claim 1.39x the buyer\'s cost in full', async () => {
      await newManager({ costToleranceMultiplier: 1.4 });
      deliver('configured', OWN_COST);
      await sellerClaims('configured', INFLATED);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(INFLATED);
      expect(signed()).toBe(INFLATED);
    });
  });

  describe('a response whose body carried no usage', () => {
    const enc = new TextEncoder();
    const INPUT = enc.encode(JSON.stringify({ messages: [{ role: 'user', content: 'Count the ants in the colony. '.repeat(400) }] }));
    const OUTPUT = enc.encode('There are many ants in the colony, more than anyone counted. '.repeat(400));
    const ESTIMATE = estimateCostFromBytes(INPUT, OUTPUT, PRICING).cost;

    it('signPerRequestAuth with no token counts at all accepts a claim 1.35x its own byte estimate in full', async () => {
      expect(ESTIMATE).toBeGreaterThan(1_000n);
      const claim = BigInt(Math.ceil(Number(ESTIMATE) * 1.35));
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: INPUT,
        outputBytes: OUTPUT,
        sellerClaimedCost: claim,
        service: 'example-model',
      });
      expect(BigInt(payload.cumulativeAmount)).toBe(claim);
    });

    it('a NeedAuth for a response with no usage counts only the buyer\'s estimate plus rounding, not a claim 1.39x above it', async () => {
      // The seller left usage out of the body: the buyer prices the answer by
      // the same estimate from the same bytes a current seller bills by.
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, null, null, store, {}, { emit: vi.fn() },
      );
      const requestBody = enc.encode(JSON.stringify({
        model: 'example-model',
        messages: [{ role: 'user', content: 'Tell me about the seeds ants carry. '.repeat(300) }],
      }));
      const response = {
        requestId: 'no-usage',
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Ants carry seeds home to eat the elaiosome. '.repeat(40) } }] })),
      };
      const billed = usageForBilling(requestBody, response);
      expect(billed.estimated).toBe(true);
      const estimate = computeCostUsdc(billed.usage.freshInputTokens, billed.usage.outputTokens, PRICING, billed.usage.cachedInputTokens);
      expect(estimate).toBeGreaterThan(1_000n);

      manager.beginPaidRequest(sellerPeerId);
      negotiator.estimateCostFromResponse({ peerId: toPeerId(sellerPeerId) }, response, 'example-model', 'no-usage', requestBody);
      manager.endPaidRequest(sellerPeerId, 'no-usage', true);
      const claim = BigInt(Math.ceil(Number(estimate) * 1.39));
      await sellerClaims('no-usage', claim);

      expect(sent).toHaveLength(1);
      expect(
        manager.getVerifiedCost(sellerPeerId),
        'verified the part of the claim above the buyer\'s estimate',
      ).toBe(estimate + ROUNDING);
      expect(signed()).toBe(claim < estimate + ROUNDING + WINDOW ? claim : estimate + ROUNDING + WINDOW);
    });
  });

  describe('a NeedAuth whose cost is above the buyer\'s price (pure price mismatch vs record-capped overclaim)', () => {
    it('caps verified cost, signed amount, and service attribution at buyer price plus rounding on a 1.25x pure price mismatch', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      manager.trackRequestService('reprice', 'example-model');
      deliver('reprice', OWN_COST);
      await sellerClaims('reprice', 125_000n, OWN_COST);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(OWN_COST + ROUNDING);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(OWN_COST + ROUNDING);

      const serviceId = getServiceMetadataId('example-model');
      expect(store.getServiceTotals(channelId)).toEqual([
        expect.objectContaining({
          serviceId,
          cumulativeAmount: (OWN_COST + ROUNDING).toString(),
          cumulativeRequestCount: '1',
        }),
      ]);
      expect(decodeSpendingAuthMetadata(sent[0]!.metadata).services).toEqual([
        expect.objectContaining({
          serviceId,
          cumulativeAmount: OWN_COST + ROUNDING,
          cumulativeRequestCount: 1n,
        }),
      ]);

      const lines = warn.mock.calls.map((args) => args.map(String).join(' '));
      const capLine = lines.find((line) => line.includes('claims 125000') && line.includes('reprice'));
      expect(capLine, `no over-claim warning in: ${lines.join('\n')}`).toBeDefined();
      expect(capLine).toContain(`${sellerPeerId.slice(0, 12)}...`);
      expect(capLine).not.toContain(sellerPeerId);
      expect(capLine).toContain(String(OWN_COST + ROUNDING));
      expect(capLine).not.toMatch(/0x[0-9a-f]{64}/i);
    });

    it('caps verified and signed on repeated 1.5x pure price mismatches across real seller cumulatives, prompts, 402 catch-ups, and restarts', async () => {
      // Frame 1: real seller records 150,000 for 100,000 tokens (pure price mismatch, excess = 49,998).
      manager.trackRequestService('pure-1.5x-1', 'example-model');
      deliver('pure-1.5x-1', OWN_COST);
      await sellerClaims('pure-1.5x-1', 150_000n, OWN_COST, undefined, 150_000n);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(OWN_COST + ROUNDING);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(OWN_COST + ROUNDING);

      // Follow-on channel-level catch-up prompt carrying the seller's running 150,000 total
      // (after the seller already accepted 100,002): stripped excess must NOT draw on overdraft.
      sent.length = 0;
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requiredCumulativeAmount: '150000',
        currentAcceptedCumulative: String(OWN_COST + ROUNDING),
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(OWN_COST + ROUNDING);

      // If the seller never received our 100,002 SpendingAuth (currentAcceptedCumulative: 0),
      // the catch-up prompt resends the already-signed 100,002 without advancing into overdraft.
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requiredCumulativeAmount: '150000',
        currentAcceptedCumulative: '0',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(1);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(OWN_COST + ROUNDING);

      // 402 catch-up retry targeting the seller's running 150,000 makes no progress and triggers no top-up
      // (letting BuyerPaymentNegotiator retire the channel for a new price agreement).
      sent.length = 0;
      await manager.extendCurrentSpendingAuth(sellerPeerId, 50_000n, mux, 150_000n);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(OWN_COST + ROUNDING);

      // Frame 2: second 1.5x pure price mismatch with the real seller's cumulative (300,000 = 150,000 + 150,000).
      manager.trackRequestService('pure-1.5x-2', 'example-model');
      deliver('pure-1.5x-2', OWN_COST);
      await sellerClaims('pure-1.5x-2', 150_000n, OWN_COST, undefined, 300_000n);
      const afterTwo = 2n * (OWN_COST + ROUNDING);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(afterTwo);
      expect(signed()).toBe(afterTwo);
      const serviceId = getServiceMetadataId('example-model');
      expect(store.getServiceTotals(channelId)).toEqual([
        expect.objectContaining({
          serviceId,
          cumulativeAmount: afterTwo.toString(),
          cumulativeRequestCount: '2',
        }),
      ]);
      expect(decodeSpendingAuthMetadata(sent[0]!.metadata).services).toEqual([
        expect.objectContaining({
          serviceId,
          cumulativeAmount: afterTwo,
          cumulativeRequestCount: 2n,
        }),
      ]);

      // Frame 3: an honest 50,000 response on the same channel (seller cumulative 350,000) is paid in full
      // while the earlier 99,996 stripped excess stays excluded.
      sent.length = 0;
      manager.trackRequestService('honest-3', 'example-model');
      deliver('honest-3', 50_000n);
      await sellerClaims('honest-3', 50_000n, 50_000n, undefined, 350_000n);
      const afterThree = afterTwo + 50_000n;
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(afterThree);
      expect(signed()).toBe(afterThree);

      // Across a buyer restart, the persisted priceMismatchExcess checkpoint still blocks a 350,000 prompt.
      store.close();
      store = new ChannelStore(tempDir);
      manager = createManager();
      sent.length = 0;
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requiredCumulativeAmount: '350000',
        currentAcceptedCumulative: afterThree.toString(),
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(afterThree);
    });

    it('validates and persists pure price-mismatch excess even when pre-signed headroom covers the claim, across a buyer restart', async () => {
      // Pre-sign 50,000 headroom (verifiedCost = 0, signed = 50,000).
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requiredCumulativeAmount: '50000',
        currentAcceptedCumulative: '0',
        deposit: reserve.toString(),
      }, mux);
      expect(signed()).toBe(50_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      // Response 1 priced at 30,000; seller claims 40,000 on 30,000 tokens with target 40,000 <= 50,000 signed.
      // Must NOT skip as stale: records verifiedCost = 30,002 and excess = 9,998, marks counted, and signs nothing.
      sent.length = 0;
      manager.trackRequestService('headroom-mismatch-1', 'example-model');
      deliver('headroom-mismatch-1', 30_000n, 'example-model');
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'headroom-mismatch-1',
        lastRequestCost: '40000',
        inputTokens: '30000',
        freshInputTokens: '30000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '40000',
        currentAcceptedCumulative: '50000',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(50_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(30_002n);

      // Replaying the same already-counted NeedAuth stays a no-op and does not double-count verified cost or excess.
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'headroom-mismatch-1',
        lastRequestCost: '40000',
        inputTokens: '30000',
        freshInputTokens: '30000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '40000',
        currentAcceptedCumulative: '50000',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(30_002n);

      // A stale cumulative prompt with no open delivery record remains a no-op.
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requiredCumulativeAmount: '40000',
        currentAcceptedCumulative: '50000',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(0);

      // Restart buyer in the middle: persisted verifiedCost (30,002) and priceMismatchExcess (9,998) survive.
      store.close();
      store = new ChannelStore(tempDir);
      manager = createManager();
      manager.syncPeerMetadataPricing(
        sellerPeerId,
        { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: {} },
        null,
      );
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(50_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(30_002n);

      // Response 2: honest 30,000 response raises seller target from 40,000 to 70,000.
      // Buyer strips the earlier 9,998 excess and signs at most 60,002 (NOT 70,000).
      sent.length = 0;
      manager.trackRequestService('headroom-honest-2', 'example-model');
      deliver('headroom-honest-2', 30_000n, 'example-model');
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'headroom-honest-2',
        lastRequestCost: '30000',
        inputTokens: '30000',
        freshInputTokens: '30000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '70000',
        currentAcceptedCumulative: '50000',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(1);
      expect(signed()).toBe(60_002n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(60_002n);
    });

    it('strips only the pure price-mismatch excess while signing prior unpaid verified catch-up', async () => {
      await newManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 20_000n });
      let available = 0n;
      vi.spyOn(manager, 'getBalance').mockImplementation(async () => ({ available, reserved: reserve }));
      manager.setChannelDepositReader(async () => reserve);

      // Prior honest response (40,000) reserve-capped at 20,000 (20,000 unpaid verified + 20,000 deferred).
      manager.trackRequestService('prior-r1', 'model-a');
      deliver('prior-r1', 40_000n, 'model-a');
      await sellerClaims('prior-r1', 40_000n, 40_000n);
      expect(signed()).toBe(20_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(40_000n);

      // Top up reserve ceiling, then seller sends a 1.5x pure price mismatch for r2 (100,000 tokens, claims 150,000)
      // with requiredCumulativeAmount = 40,000 + 150,000 = 190,000.
      available = 1_000_000n;
      reserve = 1_000_000n;
      await manager.reconcileReserveAmount(sellerPeerId, reserve);
      sent.length = 0;

      manager.trackRequestService('pure-r2', 'model-b');
      deliver('pure-r2', OWN_COST, 'model-b');
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'pure-r2',
        lastRequestCost: '150000',
        inputTokens: OWN_COST.toString(),
        freshInputTokens: OWN_COST.toString(),
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '190000',
        currentAcceptedCumulative: '20000',
        deposit: reserve.toString(),
      }, mux);

      const expected = 40_000n + OWN_COST + ROUNDING;
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(expected);
      expect(signed()).toBe(expected);
      const services = new Map(
        decodeSpendingAuthMetadata(sent[0]!.metadata).services.map((row) => [row.serviceId, row.cumulativeAmount]),
      );
      expect(services.get(getServiceMetadataId('model-a'))).toBe(40_000n);
      expect(services.get(getServiceMetadataId('model-b'))).toBe(OWN_COST + ROUNDING);
    });

    it('handles reserve-ceiling and headroom-covered pure price mismatches without overpaying or triggering a spurious top-up', async () => {
      // Reserve ceiling 120,000: pure price mismatch (100,000 tokens claiming 150,000) has signingTarget 100,002 <= 120,000,
      // so it must sign 100,002 rather than jumping to the 120,000 ceiling.
      await newManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 120_000n });
      let available = 0n;
      vi.spyOn(manager, 'getBalance').mockImplementation(async () => ({ available, reserved: reserve }));
      manager.setChannelDepositReader(async () => reserve);

      manager.trackRequestService('ceil-pure', 'model-a');
      deliver('ceil-pure', OWN_COST, 'model-a');
      await sellerClaims('ceil-pure', 150_000n, OWN_COST, undefined, 150_000n);
      expect(signed()).toBe(OWN_COST + ROUNDING);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);

      // With buyer balance available and minAdvance (150,002) above the 120,000 ceiling,
      // a 402 targeting the seller's running 150,000 (already covered once 49,998 excess is stripped)
      // must make no progress and send no spurious ReserveAuth top-up.
      available = 1_000_000n;
      sent.length = 0;
      await manager.extendCurrentSpendingAuth(sellerPeerId, 50_000n, mux, 150_000n);
      expect(sent).toHaveLength(0);
      expect(manager.hasPendingReserveAuth(sellerPeerId)).toBe(false);
      expect(signed()).toBe(OWN_COST + ROUNDING);

      // Headroom-covered pure price mismatch: buyer already signed 50,000 headroom, response costs 30,000,
      // seller claims 60,000 (required 60,000 > 50,000, but stripped signingTarget 30,002 <= 50,000).
      // Must count 30,002 verified and defer attribution without advancing signed beyond 50,000.
      await newManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: RESERVE });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requiredCumulativeAmount: '50000',
        currentAcceptedCumulative: '0',
        deposit: reserve.toString(),
      }, mux);
      expect(signed()).toBe(50_000n);
      sent.length = 0;

      manager.trackRequestService('headroom-pure', 'model-b');
      deliver('headroom-pure', 30_000n, 'model-b');
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'headroom-pure',
        lastRequestCost: '60000',
        inputTokens: '30000',
        freshInputTokens: '30000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '60000',
        currentAcceptedCumulative: '50000',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(50_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(30_002n);

      const closeReq = await manager.buildCloseChannelRequest(sellerPeerId);
      expect(closeReq.cumulativeAmount).toBe('50000');
      expect(decodeSpendingAuthMetadata(closeReq.metadata!).services).toEqual([
        expect.objectContaining({
          serviceId: getServiceMetadataId('model-b'),
          cumulativeAmount: 30_002n,
        }),
      ]);
    });

    it('floors 402 catch-up at verified cost plus payable open ledger records when a seller forgave earlier price-mismatch excess', async () => {
      // Request 1: 1.5x pure price mismatch (100,000 buyer cost, 150,000 claim) -> signs 100,002, stores 49,998 excess.
      manager.trackRequestService('forgive-1', 'model-a');
      deliver('forgive-1', OWN_COST, 'model-a');
      await sellerClaims('forgive-1', 150_000n, OWN_COST, undefined, 150_000n);
      expect(signed()).toBe(OWN_COST + ROUNDING);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);

      // Request 2: honest 50,000 response delivered into the open ledger, whose NeedAuth was lost.
      // A seller that forgave the 49,998 excess sends a 402 targeting 150,002 (100,002 + 50,000):
      // flooring at verifiedCost + payableOpen (150,002) signs the full 150,002 instead of 100,004.
      manager.trackRequestService('forgive-2', 'model-b');
      deliver('forgive-2', 50_000n, 'model-b');
      sent.length = 0;
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 150_002n);
      expect(sent).toHaveLength(1);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(150_002n);
      expect(signed()).toBe(150_002n);
    });

    it('keeps the combined verified plus open-payable catch-up floor unchanged when reopening counts a subset of open ledger records', async () => {
      // Fill the 50,000 overdraft window with a record-capped claim, then record a pure price mismatch.
      manager.trackRequestService('cq1-window', 'model-a');
      deliver('cq1-window', 10_000n, 'model-a');
      await sellerClaims('cq1-window', 60_002n, 60_002n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(10_002n);
      expect(signed()).toBe(60_002n);

      manager.trackRequestService('cq1-mismatch', 'model-a');
      deliver('cq1-mismatch', 20_000n, 'model-a');
      await sellerClaims('cq1-mismatch', 50_000n, 20_000n, undefined, 110_002n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(30_004n);
      expect(signed()).toBe(80_004n); // overdraft window still full (30,004 + 50,000)

      // Subcase A: two payable open records (80,000 + 40,000) + one unpayable cut-off record (50,000).
      // Reopening for target 105,000 counts only the first payable record (30,004 + 80,000 = 110,004 >= 105,000),
      // leaving the second open; combined verified + open-payable stays 150,004 and target stays 105,000.
      manager.trackRequestService('cq1-open-1', 'model-a');
      deliver('cq1-open-1', 80_000n, 'model-a');
      manager.trackRequestService('cq1-open-2', 'model-b');
      deliver('cq1-open-2', 40_000n, 'model-b');
      manager.recordDeliveredResponse(sellerPeerId, 'cq1-cutoff', { costUsdc: 50_000n, cutOff: true });
      sent.length = 0;

      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 105_000n);
      expect(sent).toHaveLength(1);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(105_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(110_004n);
      expect(signed()).toBe(105_000n);

      // The second open record (40,000) remained uncounted and is still payable on the next catch-up.
      sent.length = 0;
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 150_004n);
      expect(sent).toHaveLength(1);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(150_004n);
      expect(signed()).toBe(150_004n);

      // Subcase B: fresh channel where the verified + open-payable floor (100,004) sits strictly between
      // stripped target (120,000 - 29,998 = 90,002) and seller target (120,000), with a cut-off record ignored.
      await newManager();
      manager.trackRequestService('cq1b-window', 'model-a');
      deliver('cq1b-window', 10_000n, 'model-a');
      await sellerClaims('cq1b-window', 60_002n, 60_002n);
      manager.trackRequestService('cq1b-mismatch', 'model-a');
      deliver('cq1b-mismatch', 20_000n, 'model-a');
      await sellerClaims('cq1b-mismatch', 50_000n, 20_000n, undefined, 110_002n);
      manager.trackRequestService('cq1b-open-1', 'model-a');
      deliver('cq1b-open-1', 30_000n, 'model-a');
      manager.trackRequestService('cq1b-open-2', 'model-b');
      deliver('cq1b-open-2', 40_000n, 'model-b');
      manager.recordDeliveredResponse(sellerPeerId, 'cq1b-cutoff', { costUsdc: 50_000n, cutOff: true });
      sent.length = 0;

      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 120_000n);
      expect(sent).toHaveLength(1);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(100_004n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_004n);
      expect(signed()).toBe(100_004n);
    });

    it('keeps overdraft-window signing for record-capped claims whose reported tokens exceed the buyer record (1.25x and repeated 1.5x) while capping service attribution at verified cost', async () => {
      manager.trackRequestService('record-cap-1', 'example-model');
      deliver('record-cap-1', OWN_COST);
      await sellerClaims('record-cap-1', 125_000n, 125_000n);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(125_000n);
      expect(decodeSpendingAuthMetadata(sent[0]!.metadata).services).toEqual([
        expect.objectContaining({
          serviceId: getServiceMetadataId('example-model'),
          cumulativeAmount: OWN_COST + ROUNDING,
          cumulativeRequestCount: 1n,
        }),
      ]);

      // Fresh channel: two 1.5x record-capped claims (seller's reported tokens price to 150,000 > buyer's 100,000)
      // verify 200,004 and sign 250,004 (bounded by one overdraft window), while attributing only 200,004 to the service.
      await newManager();
      manager.trackRequestService('first', 'example-model');
      deliver('first', OWN_COST);
      await sellerClaims('first', 150_000n, 150_000n);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(150_000n);

      manager.trackRequestService('second', 'example-model');
      deliver('second', OWN_COST);
      await sellerClaims('second', 150_000n, 150_000n);
      const verified = manager.getVerifiedCost(sellerPeerId);
      expect(verified).toBe(2n * (OWN_COST + ROUNDING));
      expect(signed()).toBe(verified + WINDOW);
      const serviceId = getServiceMetadataId('example-model');
      expect(store.getServiceTotals(channelId)).toEqual([
        expect.objectContaining({
          serviceId,
          cumulativeAmount: verified.toString(),
          cumulativeRequestCount: '2',
        }),
      ]);
      expect(decodeSpendingAuthMetadata(sent[1]!.metadata).services).toEqual([
        expect.objectContaining({
          serviceId,
          cumulativeAmount: verified,
          cumulativeRequestCount: 2n,
        }),
      ]);
    });

    it('attributes only the response claim to its service when signedDelta includes unrelated catch-up or headroom', async () => {
      // Honest response (10,000) accompanied by 20,000 of unrelated catch-up/headroom in requiredCumulativeAmount.
      manager.trackRequestService('catchup-honest', 'model-honest');
      deliver('catchup-honest', 10_000n, 'model-honest');
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'catchup-honest',
        lastRequestCost: '10000',
        inputTokens: '10000',
        freshInputTokens: '10000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '30000',
        currentAcceptedCumulative: '0',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(1);
      expect(signed()).toBe(30_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(10_000n);

      // Record-capped response (buyer cost 10,000, seller reports 15,000 tokens and claims 15,000) accompanied by 5,000 extra headroom (signedDelta = 20,000).
      manager.trackRequestService('catchup-record-capped', 'model-record-capped');
      deliver('catchup-record-capped', 10_000n, 'model-record-capped');
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'catchup-record-capped',
        lastRequestCost: '15000',
        inputTokens: '15000',
        freshInputTokens: '15000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '50000',
        currentAcceptedCumulative: '30000',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(2);
      expect(signed()).toBe(50_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(20_002n);

      // Pure price-mismatch response (buyer cost 10,000, seller reports 10,000 tokens and claims 15,000)
      // accompanied by 5,000 extra headroom (required 70,000 -> stripped by 4,998 to 65,002; service gets 10,002).
      manager.trackRequestService('catchup-pure-mismatch', 'model-pure-mismatch');
      deliver('catchup-pure-mismatch', 10_000n, 'model-pure-mismatch');
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'catchup-pure-mismatch',
        lastRequestCost: '15000',
        inputTokens: '10000',
        freshInputTokens: '10000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '70000',
        currentAcceptedCumulative: '50000',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(3);
      expect(signed()).toBe(65_002n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(30_004n);

      // Mismatch-stripped frame (buyer recorded a zero-cost cut-off attempt, seller claims 10,000 on top of its 70,000 running total):
      // stripping the prior 4,998 pure price-mismatch excess leaves 75,002, signed inside overdraft as a prompt,
      // while attributing 0 spend and 0 requests to its service.
      manager.trackRequestService('mismatch-cutoff', 'model-cutoff');
      manager.recordDeliveredResponse(sellerPeerId, 'mismatch-cutoff', { costUsdc: 0n, cutOff: true, service: 'model-cutoff' });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'mismatch-cutoff',
        lastRequestCost: '10000',
        inputTokens: '10000',
        freshInputTokens: '10000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '80000',
        currentAcceptedCumulative: '65002',
        deposit: reserve.toString(),
      }, mux);
      expect(sent).toHaveLength(4);
      expect(signed()).toBe(75_002n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(30_004n);

      const honestId = getServiceMetadataId('model-honest');
      const recordCappedId = getServiceMetadataId('model-record-capped');
      const pureMismatchId = getServiceMetadataId('model-pure-mismatch');
      const cutoffId = getServiceMetadataId('model-cutoff');
      const storedById = new Map(store.getServiceTotals(channelId).map((row) => [row.serviceId, row]));
      expect(storedById.get(honestId)).toEqual(expect.objectContaining({
        cumulativeAmount: '10000',
        cumulativeRequestCount: '1',
      }));
      expect(storedById.get(recordCappedId)).toEqual(expect.objectContaining({
        cumulativeAmount: '10002',
        cumulativeRequestCount: '1',
      }));
      expect(storedById.get(pureMismatchId)).toEqual(expect.objectContaining({
        cumulativeAmount: '10002',
        cumulativeRequestCount: '1',
      }));
      expect(storedById.get(cutoffId)).toEqual(expect.objectContaining({
        cumulativeAmount: '0',
        cumulativeRequestCount: '0',
      }));
      const metadataById = new Map(
        decodeSpendingAuthMetadata(sent[sent.length - 1]!.metadata).services.map((row) => [row.serviceId, row]),
      );
      expect(metadataById.get(honestId)?.cumulativeAmount).toBe(10_000n);
      expect(metadataById.get(recordCappedId)?.cumulativeAmount).toBe(10_002n);
      expect(metadataById.get(pureMismatchId)?.cumulativeAmount).toBe(10_002n);
      expect(metadataById.get(cutoffId)?.cumulativeAmount).toBe(0n);
    });

    it('keeps total attributed service spend at or below signed cumulative when post-response signing counts a response after a record-capped NeedAuth', async () => {
      // 1. Record-capped NeedAuth signs 125,000 (verified 100,002) and attributes only 100,002 to model-a,
      //    leaving the 24,998 unverified overdraft headroom unattributed.
      manager.trackRequestService('reprice-a', 'model-a');
      deliver('reprice-a', OWN_COST, 'model-a');
      await sellerClaims('reprice-a', 125_000n, 125_000n);
      expect(signed()).toBe(125_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);

      // 2. A second response on model-b (cost 40,000) has no NeedAuth and is counted by signPerRequestAuth
      //    (e.g. before cooperative close): signed rises by 15,002 to 140,002, and model-b gets its full 40,000.
      manager.trackRequestService('post-b', 'model-b');
      deliver('post-b', 40_000n, 'model-b');
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: new Uint8Array(),
        outputBytes: new Uint8Array(),
        reportedInputTokens: 40_000n,
        reportedOutputTokens: 0n,
        service: 'model-b',
        requestId: 'post-b',
      });
      expect(signed()).toBe(140_002n);
      expect(BigInt(payload.cumulativeAmount)).toBe(140_002n);

      const stored = store.getServiceTotals(channelId);
      const storedById = new Map(stored.map((row) => [row.serviceId, BigInt(row.cumulativeAmount)]));
      expect(storedById.get(getServiceMetadataId('model-a'))).toBe(100_002n);
      expect(storedById.get(getServiceMetadataId('model-b'))).toBe(40_000n);
      const storedSum = stored.reduce((sum, row) => sum + BigInt(row.cumulativeAmount), 0n);
      expect(storedSum).toBeLessThanOrEqual(signed());
      expect(storedSum).toBe(140_002n);

      const metadataSum = decodeSpendingAuthMetadata(payload.metadata).services
        .reduce((sum, row) => sum + row.cumulativeAmount, 0n);
      expect(metadataSum).toBeLessThanOrEqual(signed());
      expect(metadataSum).toBe(140_002n);
    });

    it('keeps total attributed service spend at or below signed cumulative when catch-up extension reopens a response after a record-capped NeedAuth', async () => {
      // 1. Record-capped NeedAuth signs 150,002 (exhausting the overdraft window: verified 100,002, maxSignable 150,002)
      //    and attributes only 100,002 to model-a, leaving the 50,000 overdraft headroom unattributed.
      manager.trackRequestService('reprice-a', 'model-a');
      deliver('reprice-a', OWN_COST, 'model-a');
      await sellerClaims('reprice-a', OWN_COST + ROUNDING + WINDOW, OWN_COST + ROUNDING + WINDOW);
      expect(signed()).toBe(150_002n);

      // 2. Response on model-b (cost 40,000) is missed; with the overdraft window collapsed, a 402 catch-up
      //    target of 160,000 reopens model-b and signs +9,998 to 160,000; model-b attributes its full 40,000
      //    while 19,998 of unverified headroom stays unattributed.
      manager.trackRequestService('reopen-b', 'model-b');
      deliver('reopen-b', 40_000n, 'model-b');
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 160_000n);
      expect(signed()).toBe(160_000n);

      const stored = store.getServiceTotals(channelId);
      const storedById = new Map(stored.map((row) => [row.serviceId, BigInt(row.cumulativeAmount)]));
      expect(storedById.get(getServiceMetadataId('model-a'))).toBe(100_002n);
      expect(storedById.get(getServiceMetadataId('model-b'))).toBe(40_000n);
      const storedSum = stored.reduce((sum, row) => sum + BigInt(row.cumulativeAmount), 0n);
      expect(storedSum).toBeLessThanOrEqual(signed());
      expect(storedSum).toBe(140_002n);
    });

    it('a claim above both its own tokens\' price and the buyer\'s cost is counted at the lower, with one warning naming the claim as sent', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const ownCost = 10_000n;
      deliver('both-caps', ownCost);
      await sellerClaims('both-caps', 900_000n, 500_000n);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(ownCost + ROUNDING);
      expect(signed()).toBe(ownCost + ROUNDING + WINDOW);

      const lines = warn.mock.calls.map((args) => args.map(String).join(' ')).filter((line) => line.includes('both-caps'));
      expect(lines, `expected one warning for the frame, got:\n${lines.join('\n')}`).toHaveLength(1);
      expect(lines[0]).toContain('claims 900000');
      expect(lines[0]).toContain('its tokens price to 500000');
      expect(lines[0]).toContain(`counting ${ownCost + ROUNDING}`);
    });
  });

  /** The example image service's context, as the buyer tracks it for each request. */
  const imageContext = () => ({
    sellerPeerId,
    provider: 'openai',
    service: 'example-image',
    serviceApiProtocol: 'openai-images' as const,
    attributes: { model: 'example-image', size: '1024x1024' },
  });

  /**
   * The example image service's token and per-image prices as the seller
   * configured them, and as the buyer reads them back from the signed
   * metadata, where every price travels as a 32-bit float.
   */
  const announceImageService = (tokenPricing: ServicePricing, imagePriceUsd: number) => {
    const metadata: PeerMetadata = {
      peerId: toPeerId(sellerPeerId),
      version: METADATA_VERSION,
      region: 'us-east-1',
      timestamp: 1_700_000_000_000,
      signature: 'b'.repeat(130),
      providers: [{
        provider: 'openai',
        services: ['example-image'],
        defaultPricing: PRICING,
        servicePricing: { 'example-image': tokenPricing },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: {
          'example-image': {
            'openai-images': {
              version: 1,
              components: [{ unit: 'output_images', priceUsd: imagePriceUsd, match: { size: '1024x1024' } }],
            },
          },
        },
        maxConcurrency: 4,
        currentLoad: 0,
      }],
    };
    const prices = (announced: PeerMetadata) => ({
      tokenPricing: announced.providers[0]!.servicePricing!['example-image']!,
      unitModel: announced.providers[0]!.serviceUnitBillingModels!['example-image']!['openai-images']!,
    });
    return { seller: prices(metadata), buyer: prices(decodeMetadata(encodeMetadata(metadata))) };
  };

  /** One generated image, as a seller reports it in its NeedAuth. */
  const ONE_IMAGE: NeedAuthPayload['billingUsage'] = { version: 1, units: { output_images: '1' } };
  /** Six generated images, as a seller reports them in its NeedAuth. */
  const SIX_IMAGES: NeedAuthPayload['billingUsage'] = { version: 1, units: { output_images: '6' } };

  /** An image answer with `images` images and, when given, the token usage it reports. */
  const imageBody = (images: number, usage?: { input_tokens: number; output_tokens: number }): Uint8Array =>
    new TextEncoder().encode(JSON.stringify({
      data: Array.from({ length: images }, () => ({ b64_json: 'AA==' })),
      ...(usage ? { usage } : {}),
    }));

  /**
   * Delivers image answers the way the buyer prices a response it received:
   * at the given prices, unless a request names its own.
   */
  const imageDeliverer = (buyerTokenPricing: ServicePricing, buyerUnitModel: UnitBillingModelV1) => {
    const negotiator = new BuyerPaymentNegotiator(
      identity, manager, null, null, store, {}, { emit: vi.fn() },
    );
    return (requestId: string, body: Uint8Array, tokenPricing = buyerTokenPricing, unitModel = buyerUnitModel): void => {
      manager.trackRequestBilling(requestId, {
        context: imageContext(),
        requestFacts: { kind: 'image', image: {} },
        tokenPricing,
        unitModel,
      });
      manager.beginPaidRequest(sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body },
        'example-image',
        requestId,
      );
      manager.endPaidRequest(sellerPeerId, requestId, true);
    };
  };

  describe('strict checks that keep refusing', () => {
    it('refuses a video claim above its advertised price, even with a configured tolerance of 1.4', async () => {
      await newManager({ costToleranceMultiplier: 1.4 });
      const unitModel = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.1 }] };
      const captured = captureUnitBillingContext({
        sellerPeerId,
        provider: 'venice',
        service: 'example-video',
        serviceApiProtocol: 'venice-video',
        request: {
          requestId: 'video',
          method: 'POST',
          path: '/api/v1/video/queue',
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ model: 'example-video', prompt: 'An ant', duration: '8s' })),
        },
      });
      manager.trackRequestBilling('video', {
        context: captured.context,
        requestFacts: captured.requestFacts,
        estimatedCostUsdc: 800_000n,
        unitModel,
      });
      manager.recordObservedUnitUsage('video', { units: { video_seconds: 8 } });
      manager.recordDeliveredResponse(sellerPeerId, 'video', { costUsdc: 800_000n });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'video',
        requiredCumulativeAmount: '1000000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: '1000000',
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { video_seconds: '8' } },
      }, mux);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    const IMAGE_MODEL = {
      version: 1 as const,
      components: [{ unit: 'output_images' as const, priceUsd: 0.04, match: { size: '1024x1024' } }],
    };
    const trackImage = (requestId: string): void => manager.trackRequestBilling(requestId, {
      context: {
        sellerPeerId,
        provider: 'openai',
        service: 'example-image',
        serviceApiProtocol: 'openai-images',
        attributes: { model: 'example-image', size: '1024x1024' },
      },
      requestFacts: { kind: 'image', image: {} },
      unitModel: IMAGE_MODEL,
    });

    it('refuses a positive unit-billed cost that omits billingUsage', async () => {
      trackImage('image-no-usage');
      manager.recordDeliveredResponse(sellerPeerId, 'image-no-usage', { costUsdc: 40_000n });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'image-no-usage',
        requiredCumulativeAmount: '40000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: '40000',
        inputTokens: '0',
        outputTokens: '0',
      }, mux);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('refuses a positive unit-billed cost whose billingUsage recomputes to zero', async () => {
      trackImage('image-zero');
      manager.recordObservedUnitUsage('image-zero', { units: { output_images: 0 } });
      manager.recordDeliveredResponse(sellerPeerId, 'image-zero', { costUsdc: 40_000n });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'image-zero',
        requiredCumulativeAmount: '40000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: '40000',
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: '0' } },
      }, mux);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('refuses a positive cost on a unit-billed protocol whose tokens price to zero', async () => {
      manager.trackRequestBilling('image-tokens-zero', {
        context: {
          sellerPeerId,
          provider: 'openai',
          service: 'example-image',
          serviceApiProtocol: 'openai-images',
          attributes: { model: 'example-image', size: '1024x1024' },
        },
        tokenPricing: PRICING,
      });
      manager.recordDeliveredResponse(sellerPeerId, 'image-tokens-zero', { costUsdc: 40_000n });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'image-tokens-zero',
        requiredCumulativeAmount: '40000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: '40000',
        inputTokens: '0',
        outputTokens: '0',
      }, mux);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('refuses invalid unit usage evidence (unparseable, unsupported, negative, overflow, or over-observed counts, or negative cost)', async () => {
      const invalidCases: Array<{
        id: string;
        lastRequestCost: string;
        requiredCumulativeAmount: string;
        billingUsage: NeedAuthPayload['billingUsage'];
      }> = [
        { id: 'img-unparseable', lastRequestCost: '40000', requiredCumulativeAmount: '40000', billingUsage: { version: 1, units: { output_images: 'abc' } } },
        { id: 'img-unsupported', lastRequestCost: '40000', requiredCumulativeAmount: '40000', billingUsage: { version: 1, units: { bogus_units: '1' } as never } },
        { id: 'img-negative-count', lastRequestCost: '40000', requiredCumulativeAmount: '40000', billingUsage: { version: 1, units: { output_images: '-1' } } },
        { id: 'img-overflow-count', lastRequestCost: '40000', requiredCumulativeAmount: '40000', billingUsage: { version: 1, units: { output_images: '9007199254740993' } } },
        { id: 'img-over-observed', lastRequestCost: '80000', requiredCumulativeAmount: '80000', billingUsage: { version: 1, units: { output_images: '2' } } },
        { id: 'img-negative-cost', lastRequestCost: '-100', requiredCumulativeAmount: '40000', billingUsage: { version: 1, units: { output_images: '1' } } },
        { id: 'img-malformed-cost', lastRequestCost: 'not-a-number', requiredCumulativeAmount: '40000', billingUsage: { version: 1, units: { output_images: '1' } } },
      ];
      for (const c of invalidCases) {
        trackImage(c.id);
        manager.recordObservedUnitUsage(c.id, { units: { output_images: 1 } });
        manager.recordDeliveredResponse(sellerPeerId, c.id, { costUsdc: 40_000n });
        await manager.handleNeedAuth(sellerPeerId, {
          channelId,
          requestId: c.id,
          requiredCumulativeAmount: c.requiredCumulativeAmount,
          currentAcceptedCumulative: '0',
          deposit: RESERVE.toString(),
          lastRequestCost: c.lastRequestCost,
          inputTokens: '0',
          outputTokens: '0',
          billingUsage: c.billingUsage,
        }, mux);
      }
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(0n);
    });

    it('authorizes the buyer\'s snapshot price plus rounding on a valid unit-billed image price mismatch without signing the excess', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      trackImage('image-over');
      manager.recordObservedUnitUsage('image-over', { units: { output_images: 1 } });
      manager.recordDeliveredResponse(sellerPeerId, 'image-over', { costUsdc: 40_000n });
      // One image at $0.04 is 40,000; the seller claims 55,000 with honest usage.
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'image-over',
        requiredCumulativeAmount: '55000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: '55000',
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: '1' } },
      }, mux);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(40_002n);
      expect(signed()).toBe(40_002n);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(40_002n);
      expect(warn).toHaveBeenCalled();

      // Post-response signing afterward does not double-count the already-paid image.
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        requestId: 'image-over',
        inputBytes: new Uint8Array(0),
        outputBytes: new Uint8Array(0),
        sellerClaimedCost: 40_000n,
        reportedInputTokens: 0n,
        reportedCachedInputTokens: 0n,
        reportedOutputTokens: 0n,
        unitUsage: { units: { output_images: 1 } },
        service: 'example-image',
      });
      expect(BigInt(payload.cumulativeAmount)).toBe(40_002n);
    });

    it('refuses a one-off video NeedAuth whose reported seconds price below the video\'s price or whose price differs, and signs the exact honest report', async () => {
      const unitModel = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.1 }] };
      const captured = captureUnitBillingContext({
        sellerPeerId,
        provider: 'venice',
        service: 'example-video',
        serviceApiProtocol: 'venice-video',
        request: {
          requestId: 'video-create',
          method: 'POST',
          path: '/api/v1/video/queue',
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ model: 'example-video', prompt: 'An ant', duration: '8s' })),
        },
      });
      const entry = { context: captured.context, requestFacts: captured.requestFacts, estimatedCostUsdc: 800_000n, unitModel };
      manager.trackRequestBilling('video-create', entry);
      const oneOff = await manager.openOneOffChannel(sellerPeerId, 'video-create', computeOneOffChannelPlan(800_000n, RESERVE, 6_500n), mux);
      await manager.handleAuthAck(sellerPeerId, { channelId: oneOff });
      manager.trackVideoJob(sellerPeerId, 'venice-video', 'job-1', entry, 'video-create');
      manager.trackVideoRetrieve(sellerPeerId, 'venice-video', 'job-1', 'video-retrieve');
      manager.recordVideoDelivered(sellerPeerId, 'venice-video', 'job-1', 'video-retrieve');
      sent.length = 0;
      const needAuth = (seconds: string, price = '800000'): NeedAuthPayload => ({
        channelId: oneOff,
        requestId: 'video-retrieve',
        requiredCumulativeAmount: price,
        currentAcceptedCumulative: '0',
        deposit: '800000',
        lastRequestCost: price,
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { video_seconds: seconds } },
      });

      // 6 of the 8 seconds price to $0.60: the $0.80 charge is above that.
      await manager.handleNeedAuth(sellerPeerId, needAuth('6'), mux);
      expect(sent, 'signed a video charge its own report prices lower').toHaveLength(0);

      // Even with all 8 seconds reported, a one-off video price above the agreed $0.80 is refused strictly.
      await manager.handleNeedAuth(sellerPeerId, needAuth('8', '880000'), mux);
      expect(sent, 'signed a one-off video charge above its exact advertised price').toHaveLength(0);

      await manager.handleNeedAuth(sellerPeerId, needAuth('8'), mux);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.cumulativeAmount).toBe('800000');
    });

    it('caps a pure-unit image overclaim at the images\' rounding allowance alone, and bounds a fabricated token+unit split on a pure-unit answer by overdraft', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { buyer } = announceImageService({ inputUsdPerMillion: 6.678333334, outputUsdPerMillion: 0 }, 0.00666708334);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      // A pure unit charge (0 tokens) gets only the images' rounding allowance (40,004): 40,005 caps at 40,004 with a warning.
      deliverImage('unit-only-over', imageBody(6));
      await sellerClaims('unit-only-over', 40_005n, 0n, SIX_IMAGES);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(40_004n);
      expect(signed()).toBe(40_004n);
      expect(warn).toHaveBeenCalled();

      // A seller cannot fabricate a token+unit split to gain a second rounding allowance of verified cost
      // on a pure-unit response: verified cost is capped at 80,002 while the 2 excess units draw from the overdraft window
      // (seller running cumulative is 40,005 + 80,004 = 120,009; stripping the prior 1 base unit leaves 120,008).
      deliverImage('two-images-fake-split', imageBody(2), PRICING, IMAGE_MODEL);
      await sellerClaims('two-images-fake-split', 80_004n, 40_000n, ONE_IMAGE, 40_005n + 80_004n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(40_004n + 80_002n);
      expect(signed()).toBe(40_004n + 80_004n);
    });

    // A priced part that float32 metadata quantization rounds to zero on the
    // buyer keeps one base unit of rounding, beside the other part's own
    // allowance (2 base units on a positive cost). 35 fresh tokens at $0.01428571429
    // per million (announced as 0.014285714), and 6 images at $0.000000083333334
    // each (announced as 8.333333e-8), sit just across half a base unit: the
    // seller's configured price rounds them up to 1, the buyer's announced
    // decimal down to 0.
    it.each([
      {
        name: 'neither part rounds to zero',
        tokenPricing: { inputUsdPerMillion: 6.678333334, outputUsdPerMillion: 0 },
        imagePriceUsd: 0.00666708334,
        tokens: 300,
        sellerTokenCost: 2_004n,
        buyerTokenCost: 2_003n,
        sellerUnitCost: 40_003n,
        buyerUnitCost: 40_002n,
        honestClaim: 42_007n,
        // 2,003 + 2 for the tokens, 40,002 + 2 for the images.
        maxAllowed: 42_009n,
      },
      {
        name: 'tokens round down to zero',
        tokenPricing: { inputUsdPerMillion: 0.01428571429, outputUsdPerMillion: 0 },
        imagePriceUsd: 0.00666708334,
        tokens: 35,
        sellerTokenCost: 1n,
        buyerTokenCost: 0n,
        sellerUnitCost: 40_003n,
        buyerUnitCost: 40_002n,
        honestClaim: 40_004n,
        // 0 + 1 for the tokens, 40,002 + 2 for the images.
        maxAllowed: 40_005n,
      },
      {
        name: 'units round down to zero',
        tokenPricing: { inputUsdPerMillion: 6.678333334, outputUsdPerMillion: 0 },
        imagePriceUsd: 0.000000083333334,
        tokens: 300,
        sellerTokenCost: 2_004n,
        buyerTokenCost: 2_003n,
        sellerUnitCost: 1n,
        buyerUnitCost: 0n,
        honestClaim: 2_005n,
        // 2,003 + 2 for the tokens, 0 + 1 for the images.
        maxAllowed: 2_006n,
      },
      {
        name: 'both tokens and units round down to zero',
        tokenPricing: { inputUsdPerMillion: 0.01428571429, outputUsdPerMillion: 0 },
        imagePriceUsd: 0.000000083333334,
        tokens: 35,
        sellerTokenCost: 1n,
        buyerTokenCost: 0n,
        sellerUnitCost: 1n,
        buyerUnitCost: 0n,
        honestClaim: 2n,
        // 0 + 1 for each part.
        maxAllowed: 2n,
      },
    ])('counts and signs an honest hybrid claim in full when $name on the buyer, and caps one base unit above both rounding allowances', async ({
      tokenPricing,
      imagePriceUsd,
      tokens,
      sellerTokenCost,
      buyerTokenCost,
      sellerUnitCost,
      buyerUnitCost,
      honestClaim,
      maxAllowed,
    }) => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const context = imageContext();
      const sixImages = { units: { output_images: 6 } };

      const { seller, buyer } = announceImageService(tokenPricing, imagePriceUsd);
      expect(computeCostUsdc(tokens, 0, seller.tokenPricing, 0)).toBe(sellerTokenCost);
      expect(computeCostUsdc(tokens, 0, buyer.tokenPricing, 0)).toBe(buyerTokenCost);
      expect(evaluateUnitBilling(seller.unitModel, context, sixImages)).toBe(sellerUnitCost);
      expect(evaluateUnitBilling(buyer.unitModel, context, sixImages)).toBe(buyerUnitCost);
      expect(sellerTokenCost + sellerUnitCost).toBe(honestClaim);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);
      const body = imageBody(6, { input_tokens: tokens, output_tokens: 0 });

      deliverImage('honest', body);
      await sellerClaims('honest', honestClaim, BigInt(tokens), SIX_IMAGES);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(honestClaim);
      expect(signed()).toBe(honestClaim);
      expect(warn).not.toHaveBeenCalled();

      // A claim at both components' rounding allowances is counted and signed in full.
      expect(maxAllowed).toBeGreaterThanOrEqual(honestClaim);
      let verified = honestClaim;
      if (maxAllowed > honestClaim) {
        sent.length = 0;
        deliverImage('at-cap', body);
        await sellerClaims('at-cap', maxAllowed, BigInt(tokens), SIX_IMAGES);
        expect(sent).toHaveLength(1);
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(verified + maxAllowed);
        expect(signed()).toBe(verified + maxAllowed);
        expect(warn).not.toHaveBeenCalled();
        verified += maxAllowed;
      }

      // One base unit above both components' rounding allowances is capped at maxAllowed (verified and signed), with a warning.
      sent.length = 0;
      deliverImage('over', body);
      await sellerClaims('over', maxAllowed + 1n, BigInt(tokens), SIX_IMAGES);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verified + maxAllowed);
      expect(signed()).toBe(verified + maxAllowed);
      expect(warn).toHaveBeenCalled();
    });

    it('closes cooperatively at an honest hybrid claim whose token part rounds to zero on the buyer', async () => {
      const { buyer } = announceImageService({ inputUsdPerMillion: 0.01428571429, outputUsdPerMillion: 0 }, 0.00666708334);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      // 40,004 = 1 + 40,003 against the buyer's 40,002 = 0 + 40,002.
      deliverImage('token-rounds-to-zero', imageBody(6, { input_tokens: 35, output_tokens: 0 }));
      await sellerClaims('token-rounds-to-zero', 40_004n, 35n, SIX_IMAGES);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(40_004n);
      expect(signed()).toBe(40_004n);
      // The cooperative close signs the same 40,004.
      expect((await manager.buildCloseChannelRequest(sellerPeerId)).cumulativeAmount).toBe('40004');
    });

    it('gives no rounding unit to free tokens, free input tokens, no tokens, or tokens the delivered answer did not carry', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { buyer } = announceImageService({ inputUsdPerMillion: 0.01428571429, outputUsdPerMillion: 0 }, 0.00666708334);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);
      const thirtyFiveTokensBody = imageBody(6, { input_tokens: 35, output_tokens: 0 });

      // Free tokens price to zero on both sides: the images keep their rounding
      // allowance (40,002 + 2 = 40,004) and the tokens get none, so 40,005 caps at 40,004 (never 40,005).
      let expectedTotal = 0n;
      let sellerTotal = 0n;
      deliverImage('free-tokens', thirtyFiveTokensBody, { inputUsdPerMillion: 0, outputUsdPerMillion: 0 });
      sellerTotal += 40_005n;
      await sellerClaims('free-tokens', 40_005n, 35n, SIX_IMAGES, sellerTotal);
      expectedTotal += 40_004n;
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(expectedTotal);
      expect(signed()).toBe(expectedTotal);

      // A paid output rate does not make free input tokens a priced component when no output tokens were reported.
      deliverImage('free-input-tokens', thirtyFiveTokensBody, { inputUsdPerMillion: 0, outputUsdPerMillion: 10 });
      sellerTotal += 40_005n;
      await sellerClaims('free-input-tokens', 40_005n, 35n, SIX_IMAGES, sellerTotal);
      expectedTotal += 40_004n;
      expect(sent).toHaveLength(2);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(expectedTotal);
      expect(signed()).toBe(expectedTotal);

      // A positive token rate gives no allowance for zero tokens.
      deliverImage('no-tokens', imageBody(6, { input_tokens: 0, output_tokens: 0 }));
      sellerTotal += 40_005n;
      await sellerClaims('no-tokens', 40_005n, 0n, SIX_IMAGES, sellerTotal);
      expectedTotal += 40_004n;
      expect(sent).toHaveLength(3);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(expectedTotal);
      expect(signed()).toBe(expectedTotal);
      expect(warn).toHaveBeenCalledTimes(3);

      // A seller cannot fabricate 35 tokens on an answer that carried none to
      // gain a second rounding unit of verified cost: the buyer's own cost of
      // the delivered answer caps it at 40,004, and the 1 excess unit draws
      // from the overdraft window.
      const verifiedBefore = manager.getVerifiedCost(sellerPeerId);
      const signedBefore = signed();
      deliverImage('fabricated-tokens', imageBody(6));
      sellerTotal += 40_005n;
      await sellerClaims('fabricated-tokens', 40_005n, 35n, SIX_IMAGES, sellerTotal);
      expect(sent).toHaveLength(4);
      expect(
        manager.getVerifiedCost(sellerPeerId) - verifiedBefore,
        'verified a rounding unit for tokens the delivered answer did not carry',
      ).toBe(40_004n);
      expect(signed()).toBe(signedBefore + 40_005n);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('with costToleranceMultiplier set to %s, refuses a priced hybrid component that rounds to zero on the buyer', async (multiplier) => {
      await newManager({ costToleranceMultiplier: multiplier });
      vi.stubEnv('ANTSEED_DEBUG', '1');
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { buyer } = announceImageService({ inputUsdPerMillion: 0.01428571429, outputUsdPerMillion: 0 }, 0.00666708334);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);
      deliverImage('invalid-tolerance', imageBody(6, { input_tokens: 35, output_tokens: 0 }));
      await sellerClaims('invalid-tolerance', 40_004n, 35n, SIX_IMAGES);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('authorizes the buyer\'s snapshot price plus rounding when seller unit pricing rises between discovery and delivery ($0.10 to $0.11 per image)', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('11'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      await newManager();

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const updatedSellerModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.11, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const provider: Provider = {
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': discoveredModel } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      };

      let sellerSpent = 0n;
      let sellerAccepted = 0n;
      const sellerPaymentManager = {
        hasSession: () => true,
        hasClosingChannel: () => false,
        getChannelByPeer: () => ({ sessionId: channelId, authMax: reserve.toString() }),
        waitForPendingAuths: async () => {},
        getAcceptedCumulative: () => sellerAccepted,
        getCumulativeSpend: () => sellerSpent,
        getEffectiveReserveMax: () => reserve,
        getInFlightReserveCost: () => 0n,
        isChannelBlocked: () => false,
        beginBillableRequest: () => {},
        endBillableRequest: () => {},
        recordSpend: (_ch: string, amount: bigint) => { sellerSpent += amount; },
        awaitAcceptedAtLeast: async (_ch: string, required: bigint) => sellerAccepted >= required,
        getPaymentRequirements: () => ({
          minBudgetPerRequest: '10000',
          suggestedAmount: '100000',
          requestId: 'img-reprice-2',
          sellerEvmAddress: sellerIdentity.wallet.address,
          pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        }),
      };

      const handler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: sellerPaymentManager as never,
        sessionTracker: null,
        channelsClient: {} as never,
        announcer: null,
        emit: () => false,
      });

      const channelsClient = {
        getSession: vi.fn(async () => ({
          buyer: identity.wallet.address,
          seller: sellerIdentity.wallet.address,
          deposit: reserve,
          settled: 0n,
          metadataHash: '0x' + '00'.repeat(32),
          deadline: 0n,
          settledAt: 0n,
          closeRequestedAt: 0n,
          status: 1,
        })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, null, channelsClient as never, store, {}, { emit: vi.fn() },
      );

      const reqBody = new TextEncoder().encode(JSON.stringify({
        model: 'example-image',
        prompt: 'An ant carrying a seed',
        size: '1024x1024',
        n: 1,
      }));
      const serializedReq: SerializedHttpRequest = {
        requestId: 'img-reprice-1',
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json' },
        body: reqBody,
      };

      // 1. Buyer tracks the request against the discovered $0.10/image snapshot.
      negotiator.trackRequestBillingContext(serializedReq, 'example-image', {
        sellerPeerId,
        provider: 'openai',
        service: 'example-image',
        serviceApiProtocol: 'openai-images',
        unitModel: discoveredModel,
        tokenPricing: zeroTokens,
      });
      manager.beginPaidRequest(sellerPeerId);

      // 2. Seller raises its live unit price to $0.11/image before the request arrives.
      provider.serviceUnitBillingModels = { 'example-image': { 'openai-images': updatedSellerModel } };

      const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
      const sellerNeedAuths: NeedAuthPayload[] = [];
      const sellerPaymentRequired: PaymentRequiredPayload[] = [];
      const sellerPayMux = {
        sendNeedAuth: (payload: NeedAuthPayload) => { sellerNeedAuths.push(payload); },
        sendPaymentRequired: (payload: PaymentRequiredPayload) => { sellerPaymentRequired.push(payload); },
      };
      const { mux: sellerProxyMux } = handler.handleConnection(
        conn as never,
        identity.peerId,
        sellerPayMux as never,
        new VerificationMux(conn as never),
      );
      await sellerProxyMux.handleFrame({
        type: MessageType.HttpRequest,
        messageId: 1,
        payload: encodeHttpRequest(serializedReq),
      });

      const responseFrame = conn.send.mock.calls
        .map(([raw]) => decodeFrame(raw)!.message)
        .find((msg) => msg.type === MessageType.HttpResponse)!;
      const deliveredHttp = decodeHttpResponse(responseFrame.payload);

      // 3. Buyer observes the delivered image and processes the seller's real $0.11 NeedAuth.
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        deliveredHttp,
        'example-image',
        'img-reprice-1',
        reqBody,
      );
      manager.endPaidRequest(sellerPeerId, 'img-reprice-1', true);

      expect(sellerNeedAuths).toHaveLength(1);
      expect(sellerNeedAuths[0]!.lastRequestCost).toBe('110000');
      expect(sellerNeedAuths[0]!.billingUsage).toEqual({ version: 1, units: { output_images: '1' } });

      await manager.handleNeedAuth(sellerPeerId, sellerNeedAuths[0]!, mux);

      // Buyer authorizes $0.10 + rounding (100,002) — never $0 and never signing the $0.01 excess.
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
      expect(signed()).toBe(100_002n);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(100_002n);
      expect(decodeSpendingAuthMetadata(sent[0]!.metadata).services).toEqual([
        expect.objectContaining({
          serviceId: getServiceMetadataId('example-image'),
          cumulativeAmount: 100_002n,
          cumulativeOutputImages: 1n,
          cumulativeRequestCount: 1n,
        }),
      ]);

      // 4. Seller accepts the buyer's 100,002 SpendingAuth, then receives a second request with
      //    spent (110,000) > accepted (100,002): the seller emits a catch-up prompt and 402 at 110,000.
      //    The buyer must NOT sign the stripped $0.01 excess on either the prompt or the 402 retry.
      sellerAccepted = BigInt(sent[0]!.cumulativeAmount);
      sent.length = 0;
      const serializedReq2: SerializedHttpRequest = {
        ...serializedReq,
        requestId: 'img-reprice-2',
      };
      await sellerProxyMux.handleFrame({
        type: MessageType.HttpRequest,
        messageId: 2,
        payload: encodeHttpRequest(serializedReq2),
      });

      expect(sellerNeedAuths.length).toBeGreaterThanOrEqual(2);
      for (const followOnPrompt of sellerNeedAuths.slice(1)) {
        expect(followOnPrompt.lastRequestCost).toBeUndefined();
        expect(followOnPrompt.requiredCumulativeAmount).toBe('110000');
        expect(followOnPrompt.currentAcceptedCumulative).toBe('100002');
        await manager.handleNeedAuth(sellerPeerId, followOnPrompt, mux);
      }
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(100_002n);

      expect(sellerPaymentRequired).toHaveLength(1);
      expect(sellerPaymentRequired[0]!.requiredCumulativeAmount).toBe('110000');
      const http402Frame = conn.send.mock.calls
        .map(([raw]) => decodeFrame(raw)!.message)
        .filter((msg) => msg.type === MessageType.HttpResponse)
        .map((msg) => decodeHttpResponse(msg.payload))
        .find((res) => res.requestId === 'img-reprice-2' && res.statusCode === 402)!;
      expect(http402Frame).toBeDefined();

      // Feed the seller's real PaymentRequired + HTTP 402 into BuyerPaymentNegotiator.handle402:
      // extendCurrentSpendingAuth makes no progress and triggers no top-up, so the negotiator
      // ghosts the old channel (for replacement ReserveAuth / _closeSupersededChannel) without
      // requesting a cooperative close or signing the stripped $0.01 excess.
      const { buyerSide: buyerConn, sellerSide: sellerCloseSide } = connectionPair();
      const buyerPayMux = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerConn);
      wireFrames(buyerConn, { payment: buyerPayMux });
      const sellerCloseMux = new PaymentMux(sellerCloseSide);
      wireFrames(sellerCloseSide, { payment: sellerCloseMux });
      const closeRequests: CloseChannelRequestPayload[] = [];
      const extraSpendingAuths: SpendingAuthPayload[] = [];
      sellerCloseMux.onSpendingAuth((payload) => { extraSpendingAuths.push(payload); });
      sellerCloseMux.onCloseChannelRequest((payload) => { closeRequests.push(payload); });
      buyerPayMux.handleFrame({
        type: MessageType.PaymentRequired,
        messageId: 1,
        payload: encodePaymentRequired(sellerPaymentRequired[0]!),
      });
      await negotiator.handle402(
        http402Frame,
        { peerId: toPeerId(sellerPeerId) },
        buyerConn,
        serializedReq2,
      );
      expect(extraSpendingAuths).toHaveLength(0);
      expect(closeRequests).toHaveLength(0);
      expect(store.getChannel(channelId)?.authMax).toBe('100002');
      expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.GHOST);
      expect(manager.getActiveSession(sellerPeerId)).toBeNull();
    });

    it('recaptures unit billing context across channel replacement against real SellerPaymentManager and verifies the retried image NeedAuth at buyer price plus rounding', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('21'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'p1-1a-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 500_000n, dataDir: subDir });

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const updatedSellerModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.11, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '500000',
      }, sellerStore);
      const { chain, close: chainClose } = fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });

      const provider: Provider = {
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': updatedSellerModel } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      };

      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
      sellerPayment.onCloseChannelRequest((payload) => {
        void seller.handleCloseChannelRequest(identity.peerId, payload, sellerPayment)
          .then((result) => sellerPayment.sendCloseChannelResult(result));
      });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 5_000_000n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerSentAuths: SpendingAuthPayload[] = [];
      const origSend = buyerPayment.sendSpendingAuth.bind(buyerPayment);
      buyerPayment.sendSpendingAuth = (payload: SpendingAuthPayload) => {
        buyerSentAuths.push(payload);
        origSend(payload);
      };
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });

      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: Date.now(),
        providers: ['openai'],
        providerPricing: { openai: { defaults: zeroTokens, services: { 'example-image': zeroTokens } } },
        providerServiceApiProtocols: { openai: { services: { 'example-image': ['openai-images'] } } },
        providerServiceUnitBillingModels: { openai: { services: { 'example-image': { 'openai-images': discoveredModel } } } },
      };

      const makeImageReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'example-image',
          prompt: 'An ant carrying a seed',
          size: '1024x1024',
          n: 1,
        })),
      });

      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        // Request 1: opens channel 1, delivers image, seller claims $0.11 -> buyer caps at $0.10 + rounding (100,002).
        const res1 = await buyerHandler.sendRequest(peerView, makeImageReq('e2e-img-1'));
        expect(res1.statusCode).toBe(200);
        await settleAsync();
        const ch1Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);

        // Request 2: hits 402 at 110,000 -> real SellerPaymentManager._closeSupersededChannel closes ch1 at 100,002
        // and opens ch2 -> retries image -> NeedAuth on channel 2.
        const res2 = await buyerHandler.sendRequest(peerView, makeImageReq('e2e-img-2'));
        expect(res2.statusCode).toBe(200);
        await settleAsync();

        const ch2Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ch2Id).not.toBe(ch1Id);
        expect(chainClose).toHaveBeenCalledTimes(1);
        expect(chain.get(ch1Id)).toEqual({ deposit: 500_000n, settled: 100_002n, status: 2 });
        // Retried image on channel 2 MUST verify and sign buyer price + rounding (100,002), NOT overdraft (50,000) or 0.
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);
        const ch2Spending = buyerSentAuths.filter((a) => a.channelId === ch2Id && a.reserveMaxAmount === undefined);
        expect(ch2Spending).toHaveLength(1);
        expect(BigInt(ch2Spending[0]!.cumulativeAmount)).toBe(100_002n);
        expect(decodeSpendingAuthMetadata(ch2Spending[0]!.metadata).services).toEqual([
          expect.objectContaining({
            serviceId: getServiceMetadataId('example-image'),
            cumulativeAmount: 100_002n,
            cumulativeOutputImages: 1n,
            cumulativeRequestCount: 1n,
          }),
        ]);
      } finally {
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('re-tracks missing unit billing context before sending when a parallel request retired the channel first', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('2a'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'p2-5-parallel-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 1_000_000n, dataDir: subDir });

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerStore);
      fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });

      const provider: Provider = {
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': discoveredModel } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      };

      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 5_000_000n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });

      // Intercept sendProxyRequest on the second request to simulate a parallel request
      // retiring the channel AFTER initial trackRequestBillingContext but BEFORE attempt() sends!
      let wipedOnce = false;
      const origTrack = negotiator.trackRequestBillingContext.bind(negotiator);
      vi.spyOn(negotiator, 'trackRequestBillingContext').mockImplementation((req, svc, route, maxVideo) => {
        const result = origTrack(req, svc, route, maxVideo);
        if (req.requestId === 'par-img-2' && !wipedOnce) {
          wipedOnce = true;
          // Simulate a parallel request's cleanupSession wiping all request billing entries.
          manager.clearRequestBilling('par-img-2');
        }
        return result;
      });

      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: Date.now(),
        providers: ['openai'],
        providerPricing: { openai: { defaults: zeroTokens, services: { 'example-image': zeroTokens } } },
        providerServiceApiProtocols: { openai: { services: { 'example-image': ['openai-images'] } } },
        providerServiceUnitBillingModels: { openai: { services: { 'example-image': { 'openai-images': discoveredModel } } } },
      };
      const makeImageReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'example-image',
          prompt: 'An ant carrying a seed',
          size: '1024x1024',
          n: 1,
        })),
      });
      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        // Open channel first with request 1.
        const r1 = await buyerHandler.sendRequest(peerView, makeImageReq('par-img-1'));
        expect(r1.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_000n);

        // Request 2 has its billing entry cleared right after initial capture; attempt() MUST re-track it
        // before sending so its NeedAuth verifies cleanly instead of being refused by the backstop!
        const r2 = await buyerHandler.sendRequest(peerView, makeImageReq('par-img-2'));
        expect(r2.statusCode).toBe(200);
        await settleAsync();
        expect(wipedOnce).toBe(true);
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(200_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(200_000n);
      } finally {
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    });

    it('refuses a positive NeedAuth on a unit-billed protocol when no request billing entry exists instead of drawing on overdraft', async () => {
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
      const imageMetadata: PeerMetadata = {
        peerId: toPeerId(sellerPeerId),
        version: METADATA_VERSION,
        providers: [{
          provider: 'openai',
          services: ['example-image'],
          defaultPricing: zeroTokens,
          servicePricing: { 'example-image': zeroTokens },
          serviceApiProtocols: { 'example-image': ['openai-images'] },
          serviceUnitBillingModels: { 'example-image': { 'openai-images': IMAGE_MODEL } },
          maxConcurrency: 4,
        }],
        region: 'us',
        timestamp: Date.now(),
        signature: '00',
      };
      // Open channel with unit-billed service metadata and a positive overdraft window.
      store.close();
      store = new ChannelStore(tempDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: RESERVE });
      channelId = await manager.authorizeSpending(
        sellerPeerId,
        mux,
        10_000n,
        RESERVE,
        zeroTokens,
        { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        imageMetadata,
      );
      await manager.handleAuthAck(sellerPeerId, { channelId });
      sent.length = 0;

      // Record a zero-cost delivery (as happens when unit metering is skipped without a billing entry),
      // with NO requestBilling entry tracked.
      manager.trackRequestService('img-no-billing-1', 'example-image');
      manager.recordDeliveredResponse(sellerPeerId, 'img-no-billing-1', { costUsdc: 0n, service: 'example-image' });
      expect(manager.getRequestBilling('img-no-billing-1')).toBeUndefined();

      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'img-no-billing-1',
        requiredCumulativeAmount: '110000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: '110000',
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: '1' } },
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      // Even if the seller omits billingUsage on that unit-billed service, still refuse rather than drawing on overdraft.
      manager.trackRequestService('img-no-billing-2', 'example-image');
      manager.recordDeliveredResponse(sellerPeerId, 'img-no-billing-2', { costUsdc: 0n, service: 'example-image' });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'img-no-billing-2',
        requiredCumulativeAmount: '110000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: '110000',
        inputTokens: '0',
        outputTokens: '0',
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('binds a downward live 402 token quote strictly to the triggering provider+service, keeps unrelated services untouched, ignores older/timestamp-less peer views, and lets fresh discovery metadata supersede it', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('22'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'p1-2a-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: RESERVE, dataDir: subDir });

      const announcedA: ServicePricing = { inputUsdPerMillion: 2, outputUsdPerMillion: 2 };
      const downwardA: ServicePricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
      const refreshedA: ServicePricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 3 };
      const olderA: ServicePricing = { inputUsdPerMillion: 4, outputUsdPerMillion: 4 };
      const serviceB: ServicePricing = { inputUsdPerMillion: 5, outputUsdPerMillion: 5 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerStore);
      fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: RESERVE,
      });

      const provider: Provider = {
        name: 'example-provider',
        services: ['chat-a', 'chat-b'],
        pricing: {
          defaults: announcedA,
          services: {
            'chat-a': downwardA,
            'chat-b': serviceB,
          },
        },
        serviceApiProtocols: {
          'chat-a': ['openai-chat-completions'],
          'chat-b': ['openai-chat-completions'],
        },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => {
          const parsed = JSON.parse(new TextDecoder().decode(req.body)) as { model: string };
          const promptTokens = parsed.model === 'chat-b' ? 10_000 : 100_000;
          return {
            requestId: req.requestId,
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              id: req.requestId,
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens },
            })),
          };
        }),
      };

      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 5_000_000n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });

      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const makePeerView = (timestamp: number | null, chatAPricing: ServicePricing): PeerInfo => ({
        peerId: toPeerId(sellerPeerId),
        lastSeen: timestamp ?? 1_000,
        providers: ['example-provider'],
        defaultInputUsdPerMillion: announcedA.inputUsdPerMillion,
        defaultOutputUsdPerMillion: announcedA.outputUsdPerMillion,
        providerPricing: {
          'example-provider': {
            defaults: announcedA,
            services: {
              'chat-a': chatAPricing,
              'chat-b': serviceB,
            },
          },
        },
        providerServiceApiProtocols: {
          'example-provider': {
            services: {
              'chat-a': ['openai-chat-completions'],
              'chat-b': ['openai-chat-completions'],
            },
          },
        },
        ...(timestamp !== null ? {
          metadata: {
            peerId: toPeerId(sellerPeerId),
            version: METADATA_VERSION,
            providers: [{
              provider: 'example-provider',
              services: ['chat-a', 'chat-b'],
              defaultPricing: announcedA,
              servicePricing: { 'chat-a': chatAPricing, 'chat-b': serviceB },
              serviceApiProtocols: {
                'chat-a': ['openai-chat-completions'],
                'chat-b': ['openai-chat-completions'],
              },
              maxConcurrency: 4,
            }],
            region: 'us',
            timestamp,
            signature: '00',
          },
        } : {}),
      });

      const makeChatReq = (requestId: string, model: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'example-provider' },
        body: new TextEncoder().encode(JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'hi' }],
        })),
      });

      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        const stalePeer = makePeerView(1_000, announcedA);

        // Request 1 hits 402 with downward $1/M quote vs announced $2/M: binds strictly to (example-provider, chat-a).
        const r1 = await buyerHandler.sendRequest(stalePeer, makeChatReq('p12-down-1', 'chat-a'));
        expect(r1.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getLiveTokenQuote(sellerPeerId, 'example-provider', 'chat-a')).toEqual(downwardA);
        expect(manager.getSessionPricing(sellerPeerId, 'chat-a', 'example-provider')).toEqual(downwardA);
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_000n);

        // Unrelated service chat-b MUST keep its $5/M rate untouched (10k tokens -> 50,000).
        expect(manager.getSessionPricing(sellerPeerId, 'chat-b', 'example-provider')).toEqual(serviceB);
        const rOther = await buyerHandler.sendRequest(stalePeer, makeChatReq('p12-other', 'chat-b'));
        expect(rOther.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(150_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(150_000n);

        // Older peer view (timestamp 500) and timestamp-less peer view MUST NOT revert pricing or clear the binding.
        negotiator.syncPeerMetadata(makePeerView(500, olderA));
        negotiator.syncPeerMetadata(makePeerView(null, olderA));
        expect(manager.getLiveTokenQuote(sellerPeerId, 'example-provider', 'chat-a')).toEqual(downwardA);
        expect(manager.getSessionPricing(sellerPeerId, 'chat-a', 'example-provider')).toEqual(downwardA);

        // Subsequent request with stalePeer keeps using the bound downward $1/M quote (caps a higher claim at $1/M + rounding).
        provider.pricing.services!['chat-a'] = announcedA;
        const r2 = await buyerHandler.sendRequest(stalePeer, makeChatReq('p12-down-2', 'chat-a'));
        expect(r2.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(250_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(250_002n);

        // Fresh discovery metadata (newer timestamp 2,000 with $3/M) supersedes the live 402 binding!
        provider.pricing.services!['chat-a'] = refreshedA;
        const freshPeer = makePeerView(2_000, refreshedA);
        const rRefreshed = await buyerHandler.sendRequest(freshPeer, makeChatReq('p12-refreshed', 'chat-a'));
        expect(rRefreshed.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getLiveTokenQuote(sellerPeerId, 'example-provider', 'chat-a')).toBeNull();
        expect(manager.getSessionPricing(sellerPeerId, 'chat-a', 'example-provider')).toEqual(refreshedA);
        // Channel was replaced (because r2 stripped excess) and rRefreshed verified full $3/M (300,000) on the new channel!
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(300_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(300_000n);
      } finally {
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('uses the latest accepted pricing snapshot for request billing and replacement 402 quote ceilings when sending through an older peer view', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('2d'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'p1-2-stale-view-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: RESERVE, dataDir: subDir });

      const rate1: ServicePricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
      const rate150: ServicePricing = { inputUsdPerMillion: 1.5, outputUsdPerMillion: 1.5 };
      const rate2: ServicePricing = { inputUsdPerMillion: 2, outputUsdPerMillion: 2 };
      const rate3: ServicePricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 3 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerStore);
      fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: RESERVE,
      });

      const provider: Provider = {
        name: 'example-provider',
        services: ['chat-a'],
        pricing: {
          defaults: rate1,
          services: { 'chat-a': rate1 },
        },
        serviceApiProtocols: {
          'chat-a': ['openai-chat-completions'],
        },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            id: req.requestId,
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000 },
          })),
        })),
      };

      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 5_000_000n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });

      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const makePeerView = (timestamp: number, chatAPricing: ServicePricing): PeerInfo => ({
        peerId: toPeerId(sellerPeerId),
        lastSeen: timestamp,
        providers: ['example-provider'],
        defaultInputUsdPerMillion: chatAPricing.inputUsdPerMillion,
        defaultOutputUsdPerMillion: chatAPricing.outputUsdPerMillion,
        providerPricing: {
          'example-provider': {
            defaults: chatAPricing,
            services: { 'chat-a': chatAPricing },
          },
        },
        providerServiceApiProtocols: {
          'example-provider': {
            services: { 'chat-a': ['openai-chat-completions'] },
          },
        },
        metadata: {
          peerId: toPeerId(sellerPeerId),
          version: METADATA_VERSION,
          providers: [{
            provider: 'example-provider',
            services: ['chat-a'],
            defaultPricing: chatAPricing,
            servicePricing: { 'chat-a': chatAPricing },
            serviceApiProtocols: { 'chat-a': ['openai-chat-completions'] },
            maxConcurrency: 4,
          }],
          region: 'us',
          timestamp,
          signature: '00',
        },
      });

      const makeChatReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'example-provider' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'chat-a',
          messages: [{ role: 'user', content: 'hi' }],
        })),
      });

      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        const olderPeer = makePeerView(1_000, rate1);
        const newerPeer = makePeerView(2_000, rate2);

        // 1. Open channel at $1/M (timestamp 1,000).
        const r1 = await buyerHandler.sendRequest(olderPeer, makeChatReq('stale-view-1'));
        expect(r1.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_000n);

        // 2. Install newer $2/M pricing (timestamp 2,000) and verify no live quote is active.
        negotiator.syncPeerMetadata(newerPeer);
        expect(manager.getLiveTokenQuote(sellerPeerId, 'example-provider', 'chat-a')).toBeNull();
        expect(manager.getSessionPricing(sellerPeerId, 'chat-a', 'example-provider')).toEqual(rate2);

        // 3. Seller now bills honestly at $2/M. Buyer sends a request through the retained OLDER $1/M peer view.
        //    Billing MUST use the installed $2/M snapshot so the honest 200,000 claim verifies and is NOT stripped!
        provider.pricing.defaults = rate2;
        provider.pricing.services!['chat-a'] = rate2;
        const r2 = await buyerHandler.sendRequest(olderPeer, makeChatReq('stale-view-2'));
        expect(r2.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(300_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(300_000n);

        // 4. Trigger channel replacement through that same older $1/M peer view:
        //    Seller briefly bills $3/M so r3 strips 99,998, then quotes $1.50/M on the replacement 402.
        //    Because the installed accepted ceiling is $2/M (NOT $1/M from olderPeer), the $1.50/M
        //    replacement quote MUST be accepted as a downward quote and bill 150,000 on the replacement channel!
        provider.pricing.defaults = rate3;
        provider.pricing.services!['chat-a'] = rate3;
        const r3 = await buyerHandler.sendRequest(olderPeer, makeChatReq('stale-view-3'));
        expect(r3.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(500_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(500_002n);

        const ch1Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        provider.pricing.defaults = rate150;
        provider.pricing.services!['chat-a'] = rate150;
        const r4 = await buyerHandler.sendRequest(olderPeer, makeChatReq('stale-view-4'));
        expect(r4.statusCode).toBe(200);
        await settleAsync();
        const ch2Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ch2Id).not.toBe(ch1Id);
        expect(manager.getLiveTokenQuote(sellerPeerId, 'example-provider', 'chat-a')).toEqual(rate150);
        expect(manager.getSessionPricing(sellerPeerId, 'chat-a', 'example-provider')).toEqual(rate150);
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(150_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(150_000n);
      } finally {
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('keeps an older free peer view free in sendRequest so a free-only gated request refuses a 402 even when a newer paid snapshot outlives a prior session', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('2a'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'p1-2-free-gate-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: 200_000n, maxReserveAmountUsdc: RESERVE, dataDir: subDir });

      const paidRate: ServicePricing = { inputUsdPerMillion: 2, outputUsdPerMillion: 2 };
      const freeRate: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
      const makePeer = (rate: ServicePricing, timestamp: number): PeerInfo => ({
        peerId: toPeerId(sellerPeerId),
        lastSeen: timestamp,
        defaultInputUsdPerMillion: rate.inputUsdPerMillion,
        defaultOutputUsdPerMillion: rate.outputUsdPerMillion,
        providers: ['example-provider'],
        providerPricing: {
          'example-provider': {
            defaults: rate,
            services: { 'chat-a': rate },
          },
        },
        metadata: {
          peerId: sellerPeerId,
          version: METADATA_VERSION,
          providers: [{
            provider: 'example-provider',
            services: ['chat-a'],
            defaultPricing: rate,
            servicePricing: { 'chat-a': rate },
            maxConcurrency: 4,
            currentLoad: 0,
          }],
          region: 'local',
          timestamp,
          signature: '00',
        },
      });
      const olderFreePeer = makePeer(freeRate, 1_000);
      const newerPaidPeer = makePeer(paidRate, 2_000);

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 5_000_000n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, null, store, {}, { emit: vi.fn() },
      );
      const { buyerSide, sellerSide } = connectionPair();
      const sellerProxy = new ProxyMux(sellerSide);
      const sellerPayment = new PaymentMux(sellerSide);
      const authsSent: SpendingAuthPayload[] = [];
      sellerPayment.onSpendingAuth((payload: SpendingAuthPayload) => {
        authsSent.push(payload);
        if (payload.reserveMaxAmount != null) {
          sellerPayment.sendAuthAck({ channelId: payload.channelId });
        }
      });
      let sellerCalls = 0;
      sellerProxy.onProxyRequest(async (req) => {
        sellerCalls += 1;
        if (sellerCalls === 1) {
          sellerPayment.sendPaymentRequired({
            minBudgetPerRequest: '50000',
            suggestedAmount: '500000',
            inputUsdPerMillion: 2,
            outputUsdPerMillion: 2,
          });
          await sellerProxy.sendProxyResponse({
            requestId: req.requestId,
            statusCode: 402,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              error: 'payment_required',
              minBudgetPerRequest: '50000',
              suggestedAmount: '500000',
              inputUsdPerMillion: 2,
              outputUsdPerMillion: 2,
            })),
          });
          return;
        }
        await sellerProxy.sendProxyResponse({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ ok: true })),
        });
      });
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: new VerificationMux(sellerSide) });

      const buyerProxy = new ProxyMux(buyerSide);
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });
      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const req: SerializedHttpRequest = {
        requestId: 'free-gate-stale-view-1',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'example-provider' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'chat-a', messages: [] })),
      };

      try {
        // Install a newer paid ($2/M) snapshot in BPM using a separate dummy mux, then end the prior session so the snapshot outlives it.
        const { buyerSide: seedSide } = connectionPair();
        const seedMux = new PaymentMux(seedSide);
        await manager.authorizeSpending(
          sellerPeerId,
          seedMux,
          50_000n,
          RESERVE,
          paidRate,
          {
            defaults: paidRate,
            services: { 'chat-a': paidRate },
            providerDefaults: { 'example-provider': paidRate },
            providerServices: { 'example-provider': { 'chat-a': paidRate } },
          },
          newerPaidPeer.metadata,
        );
        manager.retireSession(sellerPeerId, CHANNEL_STATUS.SETTLED);
        expect(manager.getActiveSession(sellerPeerId)).toBeNull();

        // External free-only gate sees the older 0/0 peer view as free.
        expect(isRequestFreeByPrice(olderFreePeer, req)).toBe(true);

        // sendRequest MUST keep the view-free route free and refuse the seller's 402 instead of paying.
        const res = await buyerHandler.sendRequest(olderFreePeer, req);
        expect(res.statusCode).toBe(409);
        const body = JSON.parse(new TextDecoder().decode(res.body)) as {
          error?: { type?: string; peer_status?: number };
        };
        expect(body.error).toMatchObject({ type: 'payment_negotiation_failed', peer_status: 409 });
        expect(authsSent).toHaveLength(0);
        expect(manager.getActiveSession(sellerPeerId)).toBeNull();
      } finally {
        negotiator.cleanup();
      }
    });

    it('still refuses a 402 when minBudgetPerRequest exceeds maxPerRequestUsdc, on a free route, or with invalid token rates', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('23'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'p1-2b-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: 50_000n, maxReserveAmountUsdc: RESERVE, dataDir: subDir });
      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 5_000_000n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, null, store, {}, { emit: vi.fn() },
      );
      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      wireFrames(sellerSide, { proxy: { handleFrame: async () => {} }, payment: sellerPayment, verification: new VerificationMux(sellerSide) });
      // Auto-ack any ReserveAuth so a buggy acceptance fails immediately instead of timing out.
      sellerPayment.onSpendingAuth((payload: SpendingAuthPayload) => {
        if (payload.reserveMaxAmount != null) sellerPayment.sendAuthAck({ channelId: payload.channelId });
      });
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      wireFrames(buyerSide, { proxy: { handleFrame: async () => {} }, payment: buyerPayment, verification: new VerificationMux(buyerSide) });
      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: 1_000,
        providers: ['example-provider'],
        providerPricing: {
          'example-provider': {
            defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
            services: { 'chat-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
          },
        },
      };
      const chatReq: SerializedHttpRequest = {
        requestId: 'p12-limit',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'example-provider' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'chat-a', messages: [] })),
      };
      const make402 = (body: Record<string, unknown>) => ({
        requestId: chatReq.requestId,
        statusCode: 402,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ error: 'payment_required', ...body })),
      });

      // 1. Live 402 quote with minBudgetPerRequest exceeding buyer maxPerRequestUsdc -> STILL refused.
      await expect(negotiator.handle402(
        make402({ minBudgetPerRequest: '200000', suggestedAmount: '500000', inputUsdPerMillion: 2, outputUsdPerMillion: 2 }),
        peerView,
        buyerSide,
        chatReq,
      )).rejects.toMatchObject({ code: 'buyer-budget-too-low' });
      expect(manager.getActiveSession(sellerPeerId)).toBeNull();
      expect(manager.getSessionPricing(sellerPeerId, 'chat-a')).toBeNull();

      // 2. Live 402 quote with negative/non-finite rate -> refused as protocol violation, never bound.
      await expect(negotiator.handle402(
        make402({ minBudgetPerRequest: '10000', suggestedAmount: '500000', inputUsdPerMillion: -5, outputUsdPerMillion: 2 }),
        peerView,
        buyerSide,
        chatReq,
      )).rejects.toMatchObject({ code: 'peer-protocol-violation' });
      expect(manager.getActiveSession(sellerPeerId)).toBeNull();
      expect(manager.getSessionPricing(sellerPeerId, 'chat-a')).toBeNull();

      // 3. Live 402 quote on a route announced as free -> refused by BuyerRequestHandler with 409 price_mismatch, never bound.
      const freePeerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: 1_000,
        providers: ['example-provider'],
        defaultInputUsdPerMillion: 0,
        defaultOutputUsdPerMillion: 0,
        providerPricing: {
          'example-provider': {
            defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
            services: { 'free-chat': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
          },
        },
        providerServiceApiProtocols: {
          'example-provider': {
            services: { 'free-chat': ['openai-chat-completions'] },
          },
        },
      };
      const freeReq: SerializedHttpRequest = {
        requestId: 'p12-free-route',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'example-provider' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'free-chat', messages: [] })),
      };
      const fakeProxyMux = {
        sendProxyRequest: (_req: SerializedHttpRequest, onResponse: (res: unknown, meta: { streamingStart: boolean }) => void) => {
          onResponse({
            requestId: freeReq.requestId,
            statusCode: 402,
            headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({
              error: 'payment_required',
              minBudgetPerRequest: '10000',
              suggestedAmount: '500000',
              inputUsdPerMillion: 2,
              outputUsdPerMillion: 2,
            })),
          }, { streamingStart: false });
        },
        cancelProxyRequest: vi.fn(),
        activeRequestCount: () => 0,
      };
      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 5_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => fakeProxyMux as never,
        getVerificationMux: () => new VerificationMux(buyerSide),
        registerPaymentMux: () => {},
      });
      const freeAnswer = await buyerHandler.sendRequest(freePeerView, freeReq);
      expect(freeAnswer.statusCode).toBe(409);
      expect(JSON.parse(new TextDecoder().decode(freeAnswer.body))).toMatchObject({
        error: {
          type: 'payment_negotiation_failed',
          peer_status: 409,
        },
      });
      expect(manager.getActiveSession(sellerPeerId)).toBeNull();
      expect(manager.getLiveTokenQuote(sellerPeerId, 'example-provider', 'free-chat')).toBeNull();
    });

    it('refuses a NeedAuth with an out-of-range explicit freshInputTokens count instead of treating it as free usage', async () => {
      deliver('overflow-fresh-1', OWN_COST);
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'overflow-fresh-1',
        lastRequestCost: '150000',
        inputTokens: '100000',
        freshInputTokens: (1n << 1024n).toString(),
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '150000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      // Also refuse safe-integer overflow (MAX_SAFE_INTEGER + 1) and freshInputTokens > inputTokens.
      for (const badFresh of [(BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString(), '100001']) {
        await manager.handleNeedAuth(sellerPeerId, {
          channelId,
          requestId: 'overflow-fresh-1',
          lastRequestCost: '150000',
          inputTokens: '100000',
          freshInputTokens: badFresh,
          cachedInputTokens: '0',
          outputTokens: '0',
          requiredCumulativeAmount: '150000',
          currentAcceptedCumulative: '0',
          deposit: RESERVE.toString(),
        }, mux);
      }
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('refuses a NeedAuth whose token pricing subtotal overflows instead of treating it as free usage', async () => {
      store.close();
      store = new ChannelStore(tempDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: RESERVE });
      channelId = await manager.authorizeSpending(
        sellerPeerId,
        mux,
        10_000n,
        RESERVE,
        { inputUsdPerMillion: 1e300, outputUsdPerMillion: 1 },
      );
      await manager.handleAuthAck(sellerPeerId, { channelId });
      sent.length = 0;

      deliver('overflow-subtotal', OWN_COST);
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'overflow-subtotal',
        lastRequestCost: '150000',
        inputTokens: '9007199254740991',
        freshInputTokens: '9007199254740991',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '150000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('returns 402 insufficient_deposits on genuine shortfall (available + releasable < requestedReserve) and zero-balance control', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('24'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'd2a-shortfall-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 500_000n, dataDir: subDir });

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const updatedSellerModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.11, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '500000',
      }, sellerStore);

      // Total deposits = 500,000; ch1 locks all 500,000 (available = 0). After paying 100,002,
      // releasable = 399,998 < replacement requestedReserve (500,000) -> genuine shortfall!
      const ledger = { available: 500_000n, reserved: 0n };
      const fake = fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });
      const baseReserve = fake.reserve.getMockImplementation()!;
      fake.reserve.mockImplementation(async (signer, buyerAddr, salt, maxAmount, deadline, sig) => {
        if (maxAmount > ledger.available) throw new Error('execution reverted: InsufficientBalance');
        const tx = await baseReserve(signer, buyerAddr, salt, maxAmount, deadline, sig);
        ledger.available -= maxAmount;
        ledger.reserved += maxAmount;
        return tx;
      });
      const baseClose = fake.close.getMockImplementation()!;
      fake.close.mockImplementation(async (signer, chId, finalAmount, metadata, sig) => {
        const ch = fake.chain.get(chId);
        const tx = await baseClose(signer, chId, finalAmount, metadata, sig);
        if (ch) {
          ledger.reserved -= ch.deposit;
          ledger.available += ch.deposit > finalAmount ? ch.deposit - finalAmount : 0n;
        }
        return tx;
      });

      const provider: Provider = {
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': updatedSellerModel } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      };

      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: ledger.available, reserved: ledger.reserved, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });
      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: Date.now(),
        providers: ['openai'],
        providerPricing: { openai: { defaults: zeroTokens, services: { 'example-image': zeroTokens } } },
        providerServiceApiProtocols: { openai: { services: { 'example-image': ['openai-images'] } } },
        providerServiceUnitBillingModels: { openai: { services: { 'example-image': { 'openai-images': discoveredModel } } } },
      };
      const makeImageReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'example-image',
          prompt: 'An ant carrying a seed',
          size: '1024x1024',
          n: 1,
        })),
      });
      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        const res1 = await buyerHandler.sendRequest(peerView, makeImageReq('d2a-short-1'));
        expect(res1.statusCode).toBe(200);
        await settleAsync();
        expect(ledger.available).toBe(0n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);

        // Replacement needs 500,000, but available (0) + releasable (399,998) < 500,000 -> 402 insufficient_deposits!
        const res2 = await buyerHandler.sendRequest(peerView, makeImageReq('d2a-short-2'));
        expect(res2.statusCode).toBe(402);
        const body2 = JSON.parse(new TextDecoder().decode(res2.body)) as { error: string; code: string };
        expect(body2.error).toBe('payment_required');
        expect(body2.code).toBe('insufficient_deposits');
      } finally {
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('does not credit Seller A\'s releasable reserve toward a different Seller B\'s replacement reserve', async () => {
      const sellerAIdentity = identityFromPrivateKeyHex('25'.repeat(32));
      const sellerBIdentity = identityFromPrivateKeyHex('26'.repeat(32));
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'd2a-diff-seller-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 1_000_000n, dataDir: subDir });

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const updatedSellerModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.11, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const sellerAStore = new ChannelStore(join(subDir, 'sellerA'));
      const sellerBStore = new ChannelStore(join(subDir, 'sellerB'));
      const ownershipA = new ResourceOwnershipStore(join(subDir, 'meteringA.db'));
      const ownershipB = new ResourceOwnershipStore(join(subDir, 'meteringB.db'));
      const sellerA = new SellerPaymentManager(sellerAIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'sellerA'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerAStore);
      const sellerB = new SellerPaymentManager(sellerBIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'sellerB'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '500000',
      }, sellerBStore);

      const ledger = { available: 1_000_000n, reserved: 0n };
      const chainA = fakeChannelChain(sellerA.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerAIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });
      const chainB = fakeChannelChain(sellerB.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerBIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });
      let suggestedReserveA = '1000000';
      const origGetReqsA = sellerA.getPaymentRequirements.bind(sellerA);
      vi.spyOn(sellerA, 'getPaymentRequirements').mockImplementation((requestId, buyerId, pricing) => ({
        ...origGetReqsA(requestId, buyerId, pricing),
        suggestedAmount: suggestedReserveA,
      }));
      const baseReserveA = chainA.reserve.getMockImplementation()!;
      chainA.reserve.mockImplementation(async (signer, buyerAddr, salt, maxAmount, deadline, sig) => {
        if (maxAmount > ledger.available) throw new Error('execution reverted: InsufficientBalance');
        const tx = await baseReserveA(signer, buyerAddr, salt, maxAmount, deadline, sig);
        ledger.available -= maxAmount;
        ledger.reserved += maxAmount;
        return tx;
      });
      const baseCloseA = chainA.close.getMockImplementation()!;
      chainA.close.mockImplementation(async (signer, chId, finalAmount, metadata, sig) => {
        const ch = chainA.chain.get(chId);
        const tx = await baseCloseA(signer, chId, finalAmount, metadata, sig);
        if (ch) {
          ledger.reserved -= ch.deposit;
          ledger.available += ch.deposit > finalAmount ? ch.deposit - finalAmount : 0n;
        }
        return tx;
      });
      const baseReserveB = chainB.reserve.getMockImplementation()!;
      chainB.reserve.mockImplementation(async (signer, buyerAddr, salt, maxAmount, deadline, sig) => {
        if (maxAmount > ledger.available) throw new Error('execution reverted: InsufficientBalance');
        return baseReserveB(signer, buyerAddr, salt, maxAmount, deadline, sig);
      });

      const makeProvider = (model: UnitBillingModelV1): Provider => ({
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': model } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      });

      const pairA = connectionPair();
      const sellerAPay = new PaymentMux(pairA.sellerSide);
      const sellerAVer = new VerificationMux(pairA.sellerSide);
      sellerAPay.onSpendingAuth((payload) => { void sellerA.handleSpendingAuth(identity.peerId, payload, sellerAPay); });
      const sellerAHandler = new SellerRequestHandler({
        identity: sellerAIdentity,
        providers: [makeProvider(updatedSellerModel)],
        sellerPaymentManager: sellerA,
        sessionTracker: null,
        channelsClient: sellerA.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownershipA,
      });
      const { mux: sellerAProxy } = sellerAHandler.handleConnection(pairA.sellerSide, identity.peerId, sellerAPay, sellerAVer);
      wireFrames(pairA.sellerSide, { proxy: sellerAProxy, payment: sellerAPay, verification: sellerAVer });

      const pairB = connectionPair();
      const sellerBPay = new PaymentMux(pairB.sellerSide);
      const sellerBVer = new VerificationMux(pairB.sellerSide);
      sellerBPay.onSpendingAuth((payload) => { void sellerB.handleSpendingAuth(identity.peerId, payload, sellerBPay); });
      const sellerBHandler = new SellerRequestHandler({
        identity: sellerBIdentity,
        providers: [makeProvider(discoveredModel)],
        sellerPaymentManager: sellerB,
        sessionTracker: null,
        channelsClient: sellerB.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownershipB,
      });
      const { mux: sellerBProxy } = sellerBHandler.handleConnection(pairB.sellerSide, identity.peerId, sellerBPay, sellerBVer);
      wireFrames(pairB.sellerSide, { proxy: sellerBProxy, payment: sellerBPay, verification: sellerBVer });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: ledger.available, reserved: ledger.reserved, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, sellerA.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerAPay = negotiator.getOrCreatePaymentMux(toPeerId(sellerAIdentity.peerId), pairA.buyerSide);
      const buyerAProxy = new ProxyMux(pairA.buyerSide);
      const buyerAVer = new VerificationMux(pairA.buyerSide);
      wireFrames(pairA.buyerSide, { proxy: buyerAProxy, payment: buyerAPay, verification: buyerAVer });

      const buyerBPay = negotiator.getOrCreatePaymentMux(toPeerId(sellerBIdentity.peerId), pairB.buyerSide);
      const buyerBProxy = new ProxyMux(pairB.buyerSide);
      const buyerBVer = new VerificationMux(pairB.buyerSide);
      wireFrames(pairB.buyerSide, { proxy: buyerBProxy, payment: buyerBPay, verification: buyerBVer });

      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async (peer) => (peer.peerId === sellerAIdentity.peerId ? pairA.buyerSide : pairB.buyerSide),
        getMux: (pid) => (pid === sellerAIdentity.peerId ? buyerAProxy : buyerBProxy),
        getVerificationMux: (pid) => (pid === sellerAIdentity.peerId ? buyerAVer : buyerBVer),
        registerPaymentMux: () => {},
      });

      const makePeerView = (pid: string): PeerInfo => ({
        peerId: toPeerId(pid),
        lastSeen: Date.now(),
        providers: ['openai'],
        providerPricing: { openai: { defaults: zeroTokens, services: { 'example-image': zeroTokens } } },
        providerServiceApiProtocols: { openai: { services: { 'example-image': ['openai-images'] } } },
        providerServiceUnitBillingModels: { openai: { services: { 'example-image': { 'openai-images': discoveredModel } } } },
      });
      const makeImageReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'example-image',
          prompt: 'An ant carrying a seed',
          size: '1024x1024',
          n: 1,
        })),
      });
      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        // 1. Seller A locks all 1,000,000 deposits -> available = 0, and r1 strips 9,998 price-mismatch excess.
        const resA = await buyerHandler.sendRequest(makePeerView(sellerAIdentity.peerId), makeImageReq('d2a-seller-a-1'));
        expect(resA.statusCode).toBe(200);
        await settleAsync();
        const chAId = manager.getActiveSession(sellerAIdentity.peerId)!.sessionId;
        expect(ledger.available).toBe(0n);
        expect(chainA.chain.size).toBe(1);

        // 2. Second request to Seller A triggers stripped-excess replacement and fails BEFORE A closes on-chain,
        //    leaving A's old channel marked GHOST locally with live replacement credit (899,998 >= Seller B's 500,000).
        suggestedReserveA = '500000';
        vi.spyOn(manager, 'authorizeSpending').mockRejectedValueOnce(new Error('halt replacement before reserve'));
        await expect(
          buyerHandler.sendRequest(makePeerView(sellerAIdentity.peerId), makeImageReq('d2a-seller-a-2')),
        ).rejects.toThrow('halt replacement before reserve');
        expect(store.getChannel(chAId)?.status).toBe(CHANNEL_STATUS.GHOST);
        const onChainA = chainA.chain.get(chAId);
        expect(onChainA?.status).toBe(1); // ACTIVE on-chain
        expect(ledger.available).toBe(0n);
        const aReleasable = onChainA!.deposit - 100_002n;
        expect(aReleasable).toBe(899_998n);
        expect(aReleasable).toBeGreaterThanOrEqual(500_000n);

        // 3. Request to different Seller B (asking for 500,000 <= A's 899,998 releasable) MUST STILL get
        //    402 insufficient_deposits with zero reserve attempts on Seller B.
        const resB = await buyerHandler.sendRequest(makePeerView(sellerBIdentity.peerId), makeImageReq('d2a-seller-b'));
        expect(resB.statusCode).toBe(402);
        const bodyB = JSON.parse(new TextDecoder().decode(resB.body)) as { error: string; code: string };
        expect(bodyB.error).toBe('payment_required');
        expect(bodyB.code).toBe('insufficient_deposits');
        expect(sellerB.channelsClient.reserve).not.toHaveBeenCalled();

        // 4. Seller A's own retry succeeds using that exact same-seller replacement credit (proving A's credit was live).
        const resA3 = await buyerHandler.sendRequest(makePeerView(sellerAIdentity.peerId), makeImageReq('d2a-seller-a-3'));
        expect(resA3.statusCode).toBe(200);
        await settleAsync();
        expect(chainA.close).toHaveBeenCalledTimes(1);
        expect(manager.getActiveSession(sellerAIdentity.peerId)?.sessionId).not.toBe(chAId);
      } finally {
        negotiator.cleanup();
        sellerAStore.close();
        sellerBStore.close();
        ownershipA.close();
        ownershipB.close();
      }
    }, 30_000);

    it('returns retryable 503 instead of insufficient_deposits when real SellerPaymentManager rejects replacement ReserveAuth, and succeeds on retry once clear', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('2b'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'd2a-rejected-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 1_000_000n, dataDir: subDir });

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const updatedSellerModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.11, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      let suggestedReserve = '1000000';
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerStore);
      const origGetReqs = seller.getPaymentRequirements.bind(seller);
      vi.spyOn(seller, 'getPaymentRequirements').mockImplementation((requestId, buyerId, pricing) => ({
        ...origGetReqs(requestId, buyerId, pricing),
        suggestedAmount: suggestedReserve,
      }));

      const ledger = { available: 1_000_000n, reserved: 0n };
      const fake = fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });
      const { chain, close: chainClose } = fake;
      const baseReserve = fake.reserve.getMockImplementation()!;
      fake.reserve.mockImplementation(async (signer, buyerAddr, salt, maxAmount, deadline, sig) => {
        if (maxAmount > ledger.available) throw new Error('execution reverted: InsufficientBalance');
        const tx = await baseReserve(signer, buyerAddr, salt, maxAmount, deadline, sig);
        ledger.available -= maxAmount;
        ledger.reserved += maxAmount;
        return tx;
      });
      const baseClose = fake.close.getMockImplementation()!;
      fake.close.mockImplementation(async (signer, chId, finalAmount, metadata, sig) => {
        const ch = chain.get(chId);
        const tx = await baseClose(signer, chId, finalAmount, metadata, sig);
        if (ch) {
          ledger.reserved -= ch.deposit;
          ledger.available += ch.deposit > finalAmount ? ch.deposit - finalAmount : 0n;
        }
        return tx;
      });

      const provider: Provider = {
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': updatedSellerModel } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      };

      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      const authOutcomes: string[] = [];
      sellerPayment.onSpendingAuth((payload) => {
        void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment).then((outcome) => {
          authOutcomes.push(outcome);
        });
      });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: ledger.available, reserved: ledger.reserved, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });
      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: Date.now(),
        providers: ['openai'],
        providerPricing: { openai: { defaults: zeroTokens, services: { 'example-image': zeroTokens } } },
        providerServiceApiProtocols: { openai: { services: { 'example-image': ['openai-images'] } } },
        providerServiceUnitBillingModels: { openai: { services: { 'example-image': { 'openai-images': discoveredModel } } } },
      };
      const makeImageReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'example-image',
          prompt: 'An ant carrying a seed',
          size: '1024x1024',
          n: 1,
        })),
      });
      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        const res1 = await buyerHandler.sendRequest(peerView, makeImageReq('d2a-rej-1'));
        expect(res1.statusCode).toBe(200);
        await settleAsync();
        const ch1Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ledger.available).toBe(0n);

        // Simulate a concurrent in-flight billable request on the real seller: _closeSupersededChannel
        // returns false and handleSpendingAuth returns 'rejected' with no AuthAck — wait out the real
        // 30s lock timeout via fake timers (matching production without synthetic markRejected).
        suggestedReserve = '500000';
        seller.beginBillableRequest(identity.peerId);
        vi.useFakeTimers();
        const res2Promise = buyerHandler.sendRequest(peerView, makeImageReq('d2a-rej-2'));
        await vi.advanceTimersByTimeAsync(6_000);
        await vi.advanceTimersByTimeAsync(31_000);
        const res2 = await res2Promise;
        vi.useRealTimers();
        expect(res2.statusCode).toBe(503);
        const body2 = JSON.parse(new TextDecoder().decode(res2.body)) as { error: { type?: string; code?: string; peer_status?: number } };
        expect(body2.error.type).toBe('payment_negotiation_failed');
        expect(body2.error.code).not.toBe('insufficient_deposits');
        expect(authOutcomes).toContain('rejected');
        expect(chainClose).not.toHaveBeenCalled();

        // Once the concurrent request finishes, retrying succeeds: ch1 closes at 100,002 and ch2 opens!
        seller.endBillableRequest(identity.peerId);
        const res3 = await buyerHandler.sendRequest(peerView, makeImageReq('d2a-rej-3'));
        expect(res3.statusCode).toBe(200);
        await settleAsync();
        const ch2Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ch2Id).not.toBe(ch1Id);
        expect(chainClose).toHaveBeenCalledTimes(1);
        expect(chain.get(ch1Id)).toEqual({ deposit: 1_000_000n, settled: 100_002n, status: 2 });
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);
      } finally {
        vi.useRealTimers();
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('retains the same-seller releasable-reserve credit when the first replacement attempt throws a non-lock error after ghosting', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('2c'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'd2a-nonlock-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 1_000_000n, dataDir: subDir });

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const updatedSellerModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.11, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      let suggestedReserve = '1000000';
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerStore);
      const origGetReqs = seller.getPaymentRequirements.bind(seller);
      vi.spyOn(seller, 'getPaymentRequirements').mockImplementation((requestId, buyerId, pricing) => ({
        ...origGetReqs(requestId, buyerId, pricing),
        suggestedAmount: suggestedReserve,
      }));

      const ledger = { available: 1_000_000n, reserved: 0n };
      const fake = fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });
      const { chain, close: chainClose } = fake;
      const baseReserve = fake.reserve.getMockImplementation()!;
      fake.reserve.mockImplementation(async (signer, buyerAddr, salt, maxAmount, deadline, sig) => {
        if (maxAmount > ledger.available) throw new Error('execution reverted: InsufficientBalance');
        const tx = await baseReserve(signer, buyerAddr, salt, maxAmount, deadline, sig);
        ledger.available -= maxAmount;
        ledger.reserved += maxAmount;
        return tx;
      });
      const baseClose = fake.close.getMockImplementation()!;
      fake.close.mockImplementation(async (signer, chId, finalAmount, metadata, sig) => {
        const ch = chain.get(chId);
        const tx = await baseClose(signer, chId, finalAmount, metadata, sig);
        if (ch) {
          ledger.reserved -= ch.deposit;
          ledger.available += ch.deposit > finalAmount ? ch.deposit - finalAmount : 0n;
        }
        return tx;
      });

      const provider: Provider = {
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': updatedSellerModel } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      };

      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: ledger.available, reserved: ledger.reserved, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });
      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 30_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: Date.now(),
        providers: ['openai'],
        providerPricing: { openai: { defaults: zeroTokens, services: { 'example-image': zeroTokens } } },
        providerServiceApiProtocols: { openai: { services: { 'example-image': ['openai-images'] } } },
        providerServiceUnitBillingModels: { openai: { services: { 'example-image': { 'openai-images': discoveredModel } } } },
      };
      const makeImageReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'example-image',
          prompt: 'An ant carrying a seed',
          size: '1024x1024',
          n: 1,
        })),
      });
      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        const res1 = await buyerHandler.sendRequest(peerView, makeImageReq('d2a-nonlock-1'));
        expect(res1.statusCode).toBe(200);
        await settleAsync();
        const ch1Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ledger.available).toBe(0n);

        // Fail the first replacement authorizeSpending with a non-lock error (e.g. transient store/send failure)
        // AFTER ch1 was ghosted.
        suggestedReserve = '500000';
        vi.spyOn(manager, 'authorizeSpending').mockRejectedValueOnce(new Error('transient store write failure'));
        await expect(buyerHandler.sendRequest(peerView, makeImageReq('d2a-nonlock-2'))).rejects.toThrow('transient store write failure');
        expect(manager.getActiveSession(sellerPeerId)).toBeNull();
        expect(chainClose).not.toHaveBeenCalled();

        // Retry: buyer has no active local session, but MUST still re-verify ch1 on-chain, credit its
        // releasable reserve, and succeed instead of returning 402 insufficient_deposits!
        const res3 = await buyerHandler.sendRequest(peerView, makeImageReq('d2a-nonlock-3'));
        expect(res3.statusCode).toBe(200);
        await settleAsync();
        const ch2Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ch2Id).not.toBe(ch1Id);
        expect(chainClose).toHaveBeenCalledTimes(1);
        expect(chain.get(ch1Id)).toEqual({ deposit: 1_000_000n, settled: 100_002n, status: 2 });
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);
      } finally {
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('persists the superseded-channel link before ghosting so a buyer restart before replacement ReserveAuth still closes and replaces against real SellerPaymentManager', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('2e'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'd2a-restart-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 1_000_000n, dataDir: subDir });

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const updatedSellerModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.11, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      let suggestedReserve = '1000000';
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerStore);
      const origGetReqs = seller.getPaymentRequirements.bind(seller);
      vi.spyOn(seller, 'getPaymentRequirements').mockImplementation((requestId, buyerId, pricing) => ({
        ...origGetReqs(requestId, buyerId, pricing),
        suggestedAmount: suggestedReserve,
      }));

      const ledger = { available: 1_000_000n, reserved: 0n };
      const fake = fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });
      const { chain, close: chainClose } = fake;
      const baseReserve = fake.reserve.getMockImplementation()!;
      fake.reserve.mockImplementation(async (signer, buyerAddr, salt, maxAmount, deadline, sig) => {
        if (maxAmount > ledger.available) throw new Error('execution reverted: InsufficientBalance');
        const tx = await baseReserve(signer, buyerAddr, salt, maxAmount, deadline, sig);
        ledger.available -= maxAmount;
        ledger.reserved += maxAmount;
        return tx;
      });
      const baseClose = fake.close.getMockImplementation()!;
      fake.close.mockImplementation(async (signer, chId, finalAmount, metadata, sig) => {
        const ch = chain.get(chId);
        const tx = await baseClose(signer, chId, finalAmount, metadata, sig);
        if (ch) {
          ledger.reserved -= ch.deposit;
          ledger.available += ch.deposit > finalAmount ? ch.deposit - finalAmount : 0n;
        }
        return tx;
      });

      const provider: Provider = {
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': updatedSellerModel } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      };

      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: ledger.available, reserved: ledger.reserved, lastActivityAt: 0n })),
      };
      const connectBuyer = (activeManager: BuyerPaymentManager, activeStore: ChannelStore) => {
        const { buyerSide, sellerSide } = connectionPair();
        const sellerPayment = new PaymentMux(sellerSide);
        const sellerVerification = new VerificationMux(sellerSide);
        sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
        const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
        wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

        const activeNegotiator = new BuyerPaymentNegotiator(
          identity, activeManager, depositsClient as never, seller.channelsClient, activeStore, {}, { emit: vi.fn() },
        );
        const buyerPayment = activeNegotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
        const buyerProxy = new ProxyMux(buyerSide);
        const buyerVerification = new VerificationMux(buyerSide);
        wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });
        const activeHandler = new BuyerRequestHandler({ requestTimeoutMs: 30_000 }, {
          localPeerId: identity.peerId,
          negotiator: activeNegotiator,
          verificationStorage: null,
          verificationSampler: null,
          getConnection: async () => buyerSide,
          getMux: () => buyerProxy,
          getVerificationMux: () => buyerVerification,
          registerPaymentMux: () => {},
        });
        return { negotiator: activeNegotiator, buyerHandler: activeHandler };
      };

      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: Date.now(),
        providers: ['openai'],
        providerPricing: { openai: { defaults: zeroTokens, services: { 'example-image': zeroTokens } } },
        providerServiceApiProtocols: { openai: { services: { 'example-image': ['openai-images'] } } },
        providerServiceUnitBillingModels: { openai: { services: { 'example-image': { 'openai-images': discoveredModel } } } },
      };
      const makeImageReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'example-image',
          prompt: 'An ant carrying a seed',
          size: '1024x1024',
          n: 1,
        })),
      });
      const settleAsync = async (activeNegotiator: BuyerPaymentNegotiator): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await activeNegotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      const first = connectBuyer(manager, store);
      let second: { negotiator: BuyerPaymentNegotiator; buyerHandler: BuyerRequestHandler } | null = null;
      try {
        // 1. Open ch1 locking all 1,000,000 deposits -> available = 0; r1 strips 9,998 excess.
        const res1 = await first.buyerHandler.sendRequest(peerView, makeImageReq('d2a-restart-1'));
        expect(res1.statusCode).toBe(200);
        await settleAsync(first.negotiator);
        const ch1Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ledger.available).toBe(0n);

        // 2. Trigger replacement and simulate crash AFTER ghosting ch1 and BEFORE sending replacement ReserveAuth.
        suggestedReserve = '500000';
        vi.spyOn(manager, 'authorizeSpending').mockRejectedValueOnce(new Error('crash before replacement ReserveAuth'));
        await expect(first.buyerHandler.sendRequest(peerView, makeImageReq('d2a-restart-2'))).rejects.toThrow('crash before replacement ReserveAuth');
        expect(store.getChannel(ch1Id)?.status).toBe(CHANNEL_STATUS.GHOST);
        expect(chainClose).not.toHaveBeenCalled();

        // 3. Full buyer restart: clean up in-memory state, close & reopen SQLite store, create fresh manager + negotiator.
        first.negotiator.cleanup();
        store.close();
        store = new ChannelStore(subDir);
        manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 1_000_000n, dataDir: subDir });
        second = connectBuyer(manager, store);

        // 4. Retry on the restarted buyer: MUST rebuild the superseded link from SQLite, re-read ch1 on-chain,
        //    credit its 899,998 releasable reserve, send replacement ReserveAuth -> real SellerPaymentManager
        //    closes ch1 at 100,002 and reserves ch2, request returns 200, and persisted link is cleared!
        const res3 = await second.buyerHandler.sendRequest(peerView, makeImageReq('d2a-restart-3'));
        expect(res3.statusCode).toBe(200);
        await settleAsync(second.negotiator);
        const ch2Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ch2Id).not.toBe(ch1Id);
        expect(chainClose).toHaveBeenCalledTimes(1);
        expect(chain.get(ch1Id)).toEqual({ deposit: 1_000_000n, settled: 100_002n, status: 2 });
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);
        expect(store.getChannel(ch1Id)?.supersededCommittedFloor ?? null).toBeNull();
      } finally {
        first.negotiator.cleanup();
        second?.negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('clears any stale supersededCommittedFloor when a channel is retired as ghost on a non-mismatch path', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('2b'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'cq3-stale-floor-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 1_000_000n, dataDir: subDir });

      const activeChannelId = '0x' + 'cc'.repeat(32);
      store.upsertChannel({
        sessionId: activeChannelId,
        peerId: sellerPeerId,
        role: 'buyer',
        sellerEvmAddr: sellerIdentity.wallet.address,
        buyerEvmAddr: identity.wallet.address,
        nonce: 0,
        authMax: '100000',
        deadline: Math.floor(Date.now() / 1000) + 3600,
        previousSessionId: '0x' + '00'.repeat(32),
        previousConsumption: '0',
        tokensDelivered: '0',
        requestCount: 0,
        reservedAt: Date.now() - 10_000,
        settledAt: null,
        settledAmount: null,
        status: CHANNEL_STATUS.ACTIVE,
        reserveMaxAmount: '1000000',
        supersededCommittedFloor: '100000',
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now() - 5_000,
      });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 0n, reserved: 1_000_000n, lastActivityAt: 0n })),
      };
      const channelsClient = {
        getSession: vi.fn(async () => ({
          buyer: identity.wallet.address,
          seller: sellerIdentity.wallet.address,
          deposit: 1_000_000n,
          settled: 0n,
          metadataHash: '0x' + '00'.repeat(32),
          deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
          settledAt: 0n,
          closeRequestedAt: 0n,
          status: 1,
        })),
        getSellerBalance: vi.fn(async () => 0n),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, channelsClient as never, store, {}, { emit: vi.fn() },
      );
      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const reserveAttempts: SpendingAuthPayload[] = [];
      sellerPayment.onSpendingAuth((payload: SpendingAuthPayload) => {
        if (payload.reserveMaxAmount != null) {
          reserveAttempts.push(payload);
          sellerPayment.sendAuthAck({ channelId: payload.channelId });
        }
      });
      wireFrames(sellerSide, { proxy: { handleFrame: async () => {} }, payment: sellerPayment, verification: new VerificationMux(sellerSide) });
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      wireFrames(buyerSide, { proxy: { handleFrame: async () => {} }, payment: buyerPayment, verification: new VerificationMux(buyerSide) });

      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: 1_000,
        defaultInputUsdPerMillion: 1,
        defaultOutputUsdPerMillion: 1,
        providers: ['example-provider'],
        providerPricing: {
          'example-provider': {
            defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
            services: { 'chat-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
          },
        },
      };
      const req: SerializedHttpRequest = {
        requestId: 'stale-floor-exhausted-1',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'example-provider' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'chat-a', messages: [] })),
      };
      // Trigger channelExhausted (`requiredCumulativeAmount > reserveMaxAmount`): non-mismatch ghost retirement.
      const exhausted402 = {
        requestId: req.requestId,
        statusCode: 402,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          error: 'payment_required',
          channelId: activeChannelId,
          requiredCumulativeAmount: '1500000',
          reserveMaxAmount: '1000000',
          minBudgetPerRequest: '50000',
          suggestedAmount: '500000',
        })),
      };

      try {
        const result = await negotiator.handle402(exhausted402, peerView, buyerSide, req);
        expect(result.action).toBe('return');
        if (result.action === 'return') {
          expect(result.response.statusCode).toBe(402);
          const body = JSON.parse(new TextDecoder().decode(result.response.body)) as { code?: string };
          expect(body.code).toBe('insufficient_deposits');
        }
        expect(store.getChannel(activeChannelId)?.status).toBe(CHANNEL_STATUS.GHOST);
        expect(store.getChannel(activeChannelId)?.supersededCommittedFloor ?? null).toBeNull();
        expect(reserveAttempts).toHaveLength(0);
      } finally {
        negotiator.cleanup();
      }
    });

    it('still returns insufficient_deposits when buyer balance is genuinely zero with no blocking reserve', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('26'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'p1-4c-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: RESERVE, dataDir: subDir });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 0n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, null, store, {}, { emit: vi.fn() },
      );
      const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false), state: 'open', on: vi.fn(), off: vi.fn() };
      const http402 = {
        requestId: 'p14c-r1',
        statusCode: 402,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          error: 'payment_required',
          minBudgetPerRequest: '10000',
          suggestedAmount: '500000',
        })),
      };
      const req1: SerializedHttpRequest = {
        requestId: 'p14c-r1',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'example-model', messages: [] })),
      };

      const res = await negotiator.handle402(http402, { peerId: toPeerId(sellerPeerId) }, conn as never, req1);
      expect(res.action).toBe('return');
      if (res.action === 'return') {
        expect(res.response.statusCode).toBe(402);
        const body = JSON.parse(new TextDecoder().decode(res.response.body)) as { error: string; code: string };
        expect(body.error).toBe('payment_required');
        expect(body.code).toBe('insufficient_deposits');
      }
    });

    it('clamps an inflated first-402 token quote to announced session defaults ($1/M announced vs $100/M quoted)', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('27'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'd1a-defaults-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 20_000_000n, dataDir: subDir });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 50_000_000n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, null, store, {}, { emit: vi.fn() },
      );
      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      wireFrames(sellerSide, { proxy: { handleFrame: async () => {} }, payment: sellerPayment, verification: new VerificationMux(sellerSide) });
      sellerPayment.onSpendingAuth((payload: SpendingAuthPayload) => {
        if (payload.reserveMaxAmount != null) sellerPayment.sendAuthAck({ channelId: payload.channelId });
      });
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      wireFrames(buyerSide, { proxy: { handleFrame: async () => {} }, payment: buyerPayment, verification: new VerificationMux(buyerSide) });

      // Seller announces $1/M defaults ONLY (no per-service override), then quotes $100/M in the first 402.
      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: 1_000,
        defaultInputUsdPerMillion: 1,
        defaultOutputUsdPerMillion: 1,
      };
      const req: SerializedHttpRequest = {
        requestId: 'd1a-defaults-r1',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })),
      };
      const http402 = {
        requestId: req.requestId,
        statusCode: 402,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({
          error: 'payment_required',
          minBudgetPerRequest: '10000',
          suggestedAmount: '20000000',
          inputUsdPerMillion: 100,
          outputUsdPerMillion: 100,
        })),
      };

      const res = await negotiator.handle402(http402, peerView, buyerSide, req);
      expect(res).toEqual({ action: 'retry' });
      expect(manager.getSessionPricing(sellerPeerId, 'unlisted-model')).toEqual({
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 1,
      });

      const activeId = manager.getActiveSession(sellerPeerId)!.sessionId;
      // 100,000 input tokens at announced $1/M = $0.10 (100,000); seller bills $10.00 (10,000,000) at its $100/M quote.
      manager.recordDeliveredResponse(sellerPeerId, req.requestId, {
        costUsdc: 100_000n,
        pricedParts: { tokenUsdc: 100_000n },
        service: 'unlisted-model',
        serviceApiProtocol: 'openai-chat-completions',
        usage: { inputTokens: 100_000n, cachedInputTokens: 0n, outputTokens: 0n },
      });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId: activeId,
        requestId: req.requestId,
        lastRequestCost: '10000000',
        inputTokens: '100000',
        freshInputTokens: '100000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '10000000',
        currentAcceptedCumulative: '0',
        deposit: '20000000',
      }, buyerPayment);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);
    });

    it('rejects a 10x live 402 token quote on both the first 402 and channel replacement until discovery metadata refreshes', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('28'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'd1a-10x-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 5_000_000n, dataDir: subDir });

      const announcedA: ServicePricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
      const inflated10x: ServicePricing = { inputUsdPerMillion: 10, outputUsdPerMillion: 10 };
      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerStore);
      fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: 5_000_000n,
      });
      const provider: Provider = {
        name: 'example-provider',
        services: ['chat-a'],
        pricing: { defaults: announcedA, services: { 'chat-a': inflated10x } },
        serviceApiProtocols: { 'chat-a': ['openai-chat-completions'] },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            id: req.requestId,
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000 },
          })),
        })),
      };
      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: 50_000_000n, reserved: 0n, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });
      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const makePeer = (timestamp: number, chatA: ServicePricing): PeerInfo => ({
        peerId: toPeerId(sellerPeerId),
        lastSeen: timestamp,
        providers: ['example-provider'],
        defaultInputUsdPerMillion: announcedA.inputUsdPerMillion,
        defaultOutputUsdPerMillion: announcedA.outputUsdPerMillion,
        providerPricing: { 'example-provider': { defaults: announcedA, services: { 'chat-a': chatA } } },
        providerServiceApiProtocols: { 'example-provider': { services: { 'chat-a': ['openai-chat-completions'] } } },
        metadata: {
          peerId: toPeerId(sellerPeerId),
          version: METADATA_VERSION,
          providers: [{
            provider: 'example-provider',
            services: ['chat-a'],
            defaultPricing: announcedA,
            servicePricing: { 'chat-a': chatA },
            serviceApiProtocols: { 'chat-a': ['openai-chat-completions'] },
            maxConcurrency: 4,
          }],
          region: 'us',
          timestamp,
          signature: '00',
        },
      });
      const makeChatReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'example-provider' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'chat-a', messages: [{ role: 'user', content: 'hi' }] })),
      });
      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        const stalePeer = makePeer(1_000, announcedA);
        // First 402 quotes $10/M (10x announced $1/M): MUST stay capped at $1/M + rounding (100,002), NOT 1,000,000!
        const res1 = await buyerHandler.sendRequest(stalePeer, makeChatReq('d1a-10x-r1'));
        expect(res1.statusCode).toBe(200);
        await settleAsync();
        const ch1Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(manager.getLiveTokenQuote(sellerPeerId, 'example-provider', 'chat-a')).toBeNull();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);

        // Request 2 hits 402 and replaces channel with another 10x quote: MUST STILL stay capped at $1/M + rounding!
        const res2 = await buyerHandler.sendRequest(stalePeer, makeChatReq('d1a-10x-r2'));
        expect(res2.statusCode).toBe(200);
        await settleAsync();
        const ch2Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ch2Id).not.toBe(ch1Id);
        expect(manager.getLiveTokenQuote(sellerPeerId, 'example-provider', 'chat-a')).toBeNull();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);

        // Once fresh discovery metadata announces the $10/M rate, the next request verifies at $10/M!
        const freshPeer = makePeer(2_000, inflated10x);
        const res3 = await buyerHandler.sendRequest(freshPeer, makeChatReq('d1a-10x-r3'));
        expect(res3.statusCode).toBe(200);
        await settleAsync();
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_000_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(1_000_000n);
      } finally {
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('credits same-seller releasable reserve via real SellerPaymentManager._closeSupersededChannel when old reserve holds all available funds', async () => {
      const sellerIdentity = identityFromPrivateKeyHex('29'.repeat(32));
      sellerPeerId = sellerIdentity.peerId;
      store.close();
      const subDir = mkdtempSync(join(tempDir, 'd2a-real-seller-'));
      store = new ChannelStore(subDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: 1_000_000n, dataDir: subDir });

      const discoveredModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.10, match: { size: '1024x1024' } }],
      };
      const updatedSellerModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0.11, match: { size: '1024x1024' } }],
      };
      const zeroTokens: ServicePricing = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };

      const sellerStore = new ChannelStore(join(subDir, 'seller'));
      const ownership = new ResourceOwnershipStore(join(subDir, 'metering.db'));
      let suggestedReserve = '1000000';
      const seller = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1',
        chainId: 31337,
        channelsContractAddress: '0x' + 'cc'.repeat(20),
        dataDir: join(subDir, 'seller'),
        minBudgetPerRequest: '10000',
        suggestedReserveAmount: '1000000',
      }, sellerStore);
      const origGetReqs = seller.getPaymentRequirements.bind(seller);
      vi.spyOn(seller, 'getPaymentRequirements').mockImplementation((requestId, buyerId, pricing) => ({
        ...origGetReqs(requestId, buyerId, pricing),
        suggestedAmount: suggestedReserve,
      }));

      // Enforce REAL on-chain deposits accounting: reserve() reverts on InsufficientBalance unless
      // _closeSupersededChannel closes the old channel and refunds (deposit - accepted) first!
      const ledger = { available: 1_000_000n, reserved: 0n };
      const fake = fakeChannelChain(seller.channelsClient, {
        buyerAddress: identity.wallet.address,
        sellerAddress: sellerIdentity.wallet.address,
        firstSignCap: 1_000_000n,
      });
      const { chain, close: chainClose } = fake;
      const baseReserve = fake.reserve.getMockImplementation()!;
      fake.reserve.mockImplementation(async (signer, buyerAddr, salt, maxAmount, deadline, sig) => {
        if (maxAmount > ledger.available) {
          throw new Error('execution reverted: InsufficientBalance');
        }
        const tx = await baseReserve(signer, buyerAddr, salt, maxAmount, deadline, sig);
        ledger.available -= maxAmount;
        ledger.reserved += maxAmount;
        return tx;
      });
      const baseClose = fake.close.getMockImplementation()!;
      fake.close.mockImplementation(async (signer, chId, finalAmount, metadata, sig) => {
        const ch = chain.get(chId);
        const tx = await baseClose(signer, chId, finalAmount, metadata, sig);
        if (ch) {
          ledger.reserved -= ch.deposit;
          ledger.available += ch.deposit > finalAmount ? ch.deposit - finalAmount : 0n;
        }
        return tx;
      });

      const provider: Provider = {
        name: 'openai',
        services: ['example-image'],
        pricing: { defaults: zeroTokens, services: { 'example-image': zeroTokens } },
        serviceApiProtocols: { 'example-image': ['openai-images'] },
        serviceUnitBillingModels: { 'example-image': { 'openai-images': updatedSellerModel } },
        maxConcurrency: 4,
        getCapacity: () => ({ current: 0, max: 4 }),
        handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: imageBody(1),
        })),
      };

      const { buyerSide, sellerSide } = connectionPair();
      const sellerPayment = new PaymentMux(sellerSide);
      const sellerVerification = new VerificationMux(sellerSide);
      sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(identity.peerId, payload, sellerPayment); });
      sellerPayment.onCloseChannelRequest((payload) => {
        void seller.handleCloseChannelRequest(identity.peerId, payload, sellerPayment)
          .then((result) => sellerPayment.sendCloseChannelResult(result));
      });
      const sellerHandler = new SellerRequestHandler({
        identity: sellerIdentity,
        providers: [provider],
        sellerPaymentManager: seller,
        sessionTracker: null,
        channelsClient: seller.channelsClient,
        announcer: null,
        emit: () => false,
        resourceOwnershipStore: ownership,
      });
      const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, identity.peerId, sellerPayment, sellerVerification);
      wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

      const depositsClient = {
        getBuyerBalance: vi.fn(async () => ({ available: ledger.available, reserved: ledger.reserved, lastActivityAt: 0n })),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, depositsClient as never, seller.channelsClient, store, {}, { emit: vi.fn() },
      );
      const buyerPayment = negotiator.getOrCreatePaymentMux(toPeerId(sellerPeerId), buyerSide);
      const buyerProxy = new ProxyMux(buyerSide);
      const buyerVerification = new VerificationMux(buyerSide);
      wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });
      const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
        localPeerId: identity.peerId,
        negotiator,
        verificationStorage: null,
        verificationSampler: null,
        getConnection: async () => buyerSide,
        getMux: () => buyerProxy,
        getVerificationMux: () => buyerVerification,
        registerPaymentMux: () => {},
      });

      const peerView: PeerInfo = {
        peerId: toPeerId(sellerPeerId),
        lastSeen: Date.now(),
        providers: ['openai'],
        providerPricing: { openai: { defaults: zeroTokens, services: { 'example-image': zeroTokens } } },
        providerServiceApiProtocols: { openai: { services: { 'example-image': ['openai-images'] } } },
        providerServiceUnitBillingModels: { openai: { services: { 'example-image': { 'openai-images': discoveredModel } } } },
      };
      const makeImageReq = (requestId: string): SerializedHttpRequest => ({
        requestId,
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', 'x-antseed-provider': 'openai' },
        body: new TextEncoder().encode(JSON.stringify({
          model: 'example-image',
          prompt: 'An ant carrying a seed',
          size: '1024x1024',
          n: 1,
        })),
      });
      const settleAsync = async (): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          await negotiator.drainPendingNeedAuth();
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      try {
        // Request 1 locks ALL 1,000,000 deposits -> availableDeposits drops to 0n!
        const res1 = await buyerHandler.sendRequest(peerView, makeImageReq('d2a-img-1'));
        expect(res1.statusCode).toBe(200);
        await settleAsync();
        const ch1Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ledger.available).toBe(0n);
        expect(ledger.reserved).toBe(1_000_000n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);

        // Request 2 hits 402 with replacement reserve 500,000 (covered by 899,998 releasable from ch1):
        // real SellerPaymentManager._closeSupersededChannel MUST close ch1 at 100,002 before locking ch2!
        suggestedReserve = '500000';
        const res2 = await buyerHandler.sendRequest(peerView, makeImageReq('d2a-img-2'));
        expect(res2.statusCode).toBe(200);
        await settleAsync();
        const ch2Id = manager.getActiveSession(sellerPeerId)!.sessionId;
        expect(ch2Id).not.toBe(ch1Id);
        expect(chainClose).toHaveBeenCalledTimes(1);
        expect(chain.get(ch1Id)).toEqual({ deposit: 1_000_000n, settled: 100_002n, status: 2 });
        expect(chain.get(ch2Id)).toEqual({ deposit: 500_000n, settled: 0n, status: 1 });
        expect(ledger.available).toBe(899_998n - 500_000n);
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_002n);
        expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_002n);
      } finally {
        negotiator.cleanup();
        sellerStore.close();
        ownership.close();
      }
    }, 30_000);

    it('trusts record.serviceApiProtocol in the unit-billed backstop when a service shares its name with chat and clears unit-billed services when metadata removes them', async () => {
      const chatPricing: ServicePricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
      const dualMetadata: PeerMetadata = {
        peerId: toPeerId(sellerPeerId),
        version: METADATA_VERSION,
        providers: [{
          provider: 'openai',
          services: ['dual-service'],
          defaultPricing: chatPricing,
          servicePricing: { 'dual-service': chatPricing },
          serviceApiProtocols: { 'dual-service': ['openai-chat-completions', 'openai-images'] },
          serviceUnitBillingModels: { 'dual-service': { 'openai-images': IMAGE_MODEL } },
          maxConcurrency: 4,
        }],
        region: 'us',
        timestamp: 1_000,
        signature: '00',
      };
      store.close();
      store = new ChannelStore(tempDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: RESERVE });
      channelId = await manager.authorizeSpending(
        sellerPeerId,
        mux,
        10_000n,
        RESERVE,
        chatPricing,
        { defaults: chatPricing, services: { 'dual-service': chatPricing }, unitBilledServices: ['dual-service'] },
        dualMetadata,
      );
      await manager.handleAuthAck(sellerPeerId, { channelId });
      sent.length = 0;

      // Chat request on 'dual-service' whose requestBilling expired (TTL), while delivered record carries
      // serviceApiProtocol = 'openai-chat-completions': MUST NOT be refused by the unit-billed name backstop!
      manager.trackRequestService('dual-chat-1', 'dual-service');
      manager.recordDeliveredResponse(sellerPeerId, 'dual-chat-1', {
        costUsdc: OWN_COST,
        pricedParts: { tokenUsdc: OWN_COST },
        service: 'dual-service',
        serviceApiProtocol: 'openai-chat-completions',
        usage: { inputTokens: 100_000n, cachedInputTokens: 0n, outputTokens: 0n },
      });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'dual-chat-1',
        lastRequestCost: '100000',
        inputTokens: '100000',
        freshInputTokens: '100000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '100000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      }, mux);
      expect(sent).toHaveLength(1);
      expect(signed()).toBe(100_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(100_000n);

      // Syncing newer metadata with NO unit-billed services clears _sessionUnitBilledServices.
      const chatOnlyMetadata: PeerMetadata = {
        ...dualMetadata,
        providers: [{
          provider: 'openai',
          services: ['dual-service'],
          defaultPricing: chatPricing,
          servicePricing: { 'dual-service': chatPricing },
          serviceApiProtocols: { 'dual-service': ['openai-chat-completions'] },
          maxConcurrency: 4,
        }],
        timestamp: 2_000,
      };
      manager.syncPeerMetadataPricing(
        sellerPeerId,
        { defaults: chatPricing, services: { 'dual-service': chatPricing } },
        2_000,
        chatOnlyMetadata,
      );
      sent.length = 0;
      manager.trackRequestService('dual-chat-2', 'dual-service');
      manager.recordDeliveredResponse(sellerPeerId, 'dual-chat-2', {
        costUsdc: OWN_COST,
        pricedParts: { tokenUsdc: OWN_COST },
        service: 'dual-service',
        usage: { inputTokens: 100_000n, cachedInputTokens: 0n, outputTokens: 0n },
      });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'dual-chat-2',
        lastRequestCost: '100000',
        inputTokens: '100000',
        freshInputTokens: '100000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '200000',
        currentAcceptedCumulative: '100000',
        deposit: RESERVE.toString(),
      }, mux);
      expect(sent).toHaveLength(1);
      expect(signed()).toBe(200_000n);
    });

    it('skips recordDeliveredResponse when response body carries overflowing token usage so a follow-on positive NeedAuth cannot draw on overdraft', async () => {
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, null, null, store, {}, { emit: vi.fn() },
      );
      const overflowBody = new TextEncoder().encode(JSON.stringify({
        id: 'overflow-resp',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1e308, completion_tokens: 0, total_tokens: 1e308 },
      }));
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId), defaultInputUsdPerMillion: 1, defaultOutputUsdPerMillion: 1 },
        {
          requestId: 'resp-overflow-1',
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: overflowBody,
        },
        'example-model',
        'resp-overflow-1',
        undefined,
        'openai-chat-completions',
      );
      manager.endPaidRequest(sellerPeerId, 'resp-overflow-1', true);

      // Because estimateCostFromResponse skipped recordDeliveredResponse, a positive NeedAuth MUST be
      // refused outright (0 signed, 0 verified) instead of drawing on the overdraft window!
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'resp-overflow-1',
        lastRequestCost: '25000',
        inputTokens: '25000',
        freshInputTokens: '25000',
        cachedInputTokens: '0',
        outputTokens: '0',
        requiredCumulativeAmount: '25000',
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
      }, mux);
      expect(sent).toHaveLength(0);
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('preserves downward-clamped session defaults across unchanged timestamp-less metadata syncs', async () => {
      const announcedDefaults: ServicePricing = { inputUsdPerMillion: 2, outputUsdPerMillion: 2 };
      const downwardDefaults: ServicePricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
      store.close();
      store = new ChannelStore(tempDir);
      manager = createManager({ maxPerRequestUsdc: WINDOW, maxReserveAmountUsdc: RESERVE });
      channelId = await manager.authorizeSpending(
        sellerPeerId,
        mux,
        10_000n,
        RESERVE,
        downwardDefaults,
        { defaults: announcedDefaults, services: {} },
      );
      await manager.handleAuthAck(sellerPeerId, { channelId });
      expect(manager.getSessionPricing(sellerPeerId)).toEqual(downwardDefaults);

      // Re-syncing the exact same timestamp-less announced pricing map MUST NOT wipe the downward defaults.
      manager.syncPeerMetadataPricing(
        sellerPeerId,
        { defaults: announcedDefaults, services: {} },
        null,
      );
      expect(manager.getSessionPricing(sellerPeerId)).toEqual(downwardDefaults);

      // Changing the announced pricing map updates session defaults to the new announced pricing.
      const updatedDefaults: ServicePricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 3 };
      manager.syncPeerMetadataPricing(
        sellerPeerId,
        { defaults: updatedDefaults, services: {} },
        null,
      );
      expect(manager.getSessionPricing(sellerPeerId)).toEqual(updatedDefaults);
    });

    it('caps signPerRequestAuth at zero on invalid or overflowing token counts in both token-only and hybrid paths', async () => {
      const overflowingTokens = BigInt(Number.MAX_SAFE_INTEGER) + 1n;

      // 1. Token-only path (ID-less): overflowing reportedInputTokens MUST cap claim at 0n (no verified/signed advance).
      const tokenResult = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: new Uint8Array(0),
        outputBytes: new Uint8Array(0),
        reportedInputTokens: overflowingTokens,
        reportedOutputTokens: 0n,
        sellerClaimedCost: 150_000n,
        service: 'example-model',
      });
      expect(BigInt(tokenResult.payload.cumulativeAmount)).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(0n);

      // 2. Hybrid path: overflowing reportedInputTokens on a unit-billed request MUST also cap at 0n.
      const imageReq: SerializedHttpRequest = {
        requestId: 'spr-hybrid-overflow',
        method: 'POST',
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'example-image', size: '1024x1024', n: 1 })),
      };
      const captured = captureUnitBillingContext({
        sellerPeerId,
        provider: 'openai',
        service: 'example-image',
        serviceApiProtocol: 'openai-images',
        request: imageReq,
      });
      manager.trackRequestBilling('spr-hybrid-overflow', {
        context: captured.context,
        requestFacts: captured.requestFacts,
        unitModel: IMAGE_MODEL,
        tokenPricing: PRICING,
      });
      const hybridResult = await manager.signPerRequestAuth(sellerPeerId, {
        requestId: 'spr-hybrid-overflow',
        inputBytes: new Uint8Array(0),
        outputBytes: new Uint8Array(0),
        reportedInputTokens: overflowingTokens,
        reportedOutputTokens: 0n,
        unitUsage: { units: { output_images: 1 } },
        sellerClaimedCost: 150_000n,
        service: 'example-image',
      });
      expect(BigInt(hybridResult.payload.cumulativeAmount)).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(0n);
    });
  });

  /**
   * A unit price with more digits than a 32-bit float keeps reaches the buyer
   * as the shortest decimal that maps back to the announced float, which can
   * sit several base units below the seller's own price on a large charge.
   */
  describe('a large unit price read back from metadata as a shorter decimal', () => {
    beforeEach(async () => {
      // A reserve of $300.00 holds three $65.78 images, with no overdraft window.
      await newManager({ maxReserveAmountUsdc: 300_000_000n, maxPerRequestUsdc: 0n });
    });

    it('counts and signs an honest claim at the seller\'s configured price in full, without a warning, and caps one above the rounding allowance', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const oneImage = { units: { output_images: 1 } };

      const { seller, buyer } = announceImageService(PRICING, 65.7780876);
      expect(buyer.unitModel.components[0]!.priceUsd).toBe(65.77808);
      expect(evaluateUnitBilling(seller.unitModel, imageContext(), oneImage)).toBe(65_778_088n);
      expect(evaluateUnitBilling(buyer.unitModel, imageContext(), oneImage)).toBe(65_778_080n);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      deliverImage('large-honest', imageBody(1));
      await sellerClaims('large-honest', 65_778_088n, 0n, ONE_IMAGE);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(65_778_088n);
      expect(signed()).toBe(65_778_088n);
      expect(warn).not.toHaveBeenCalled();

      // The allowance on the buyer's 65,778,080 is 65,778,089: a claim at it is counted and signed in full.
      expect(maxAcceptableClaim(65_778_080n, 1)).toBe(65_778_089n);
      sent.length = 0;
      deliverImage('large-at-cap', imageBody(1));
      await sellerClaims('large-at-cap', 65_778_089n, 0n, ONE_IMAGE);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(65_778_088n + 65_778_089n);
      expect(signed()).toBe(65_778_088n + 65_778_089n);
      expect(warn).not.toHaveBeenCalled();

      // One base unit more is capped at the rounding allowance (65,778,089) with a warning, without signing the excess.
      sent.length = 0;
      deliverImage('large-over', imageBody(1));
      await sellerClaims('large-over', 65_778_090n, 0n, ONE_IMAGE);
      const spendingAuths = sent.filter((p) => p.reserveMaxAmount === undefined);
      expect(spendingAuths).toHaveLength(1);
      expect(BigInt(spendingAuths[0]!.cumulativeAmount)).toBe(65_778_088n + 2n * 65_778_089n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(65_778_088n + 2n * 65_778_089n);
      expect(signed()).toBe(65_778_088n + 2n * 65_778_089n);
      expect(warn).toHaveBeenCalled();
    });
  });

  /**
   * A charge with one priced part (images, or tokens) that the seller's
   * configured price rounds to one base unit and the buyer's announced decimal
   * (quantized through 32-bit float metadata) rounds to zero, on a channel
   * with no overdraft window: only cost the buyer verifies can be signed.
   */
  describe('a single priced part that rounds to zero on the buyer, with no overdraft window', () => {
    const sixImages = { units: { output_images: 6 } };
    /** 6 images at $0.000000083333334 each cross half a base unit on float32 announce, beside $1 per million tokens. */
    const halfUnitImage = () => announceImageService(PRICING, 0.000000083333334);
    /** 35 fresh tokens at $0.01428571429 per million cross half a base unit on float32 announce, beside a $0.00666708334 image. */
    const halfUnitTokens = () => announceImageService({ inputUsdPerMillion: 0.01428571429, outputUsdPerMillion: 0 }, 0.00666708334);

    /** Delivers a chat answer reporting `inputTokens` input tokens, priced the way the buyer prices a response it received. */
    const deliverChat = (requestId: string, inputTokens: number, tokenPricing: ServicePricing): void => {
      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, null, null, store, {}, { emit: vi.fn() },
      );
      manager.trackRequestBilling(requestId, {
        context: { sellerPeerId, provider: 'openai', service: 'example-model', serviceApiProtocol: 'openai-chat-completions' },
        tokenPricing,
      });
      manager.beginPaidRequest(sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        {
          requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            choices: [{ index: 0, message: { role: 'assistant', content: 'Ants.' } }],
            usage: { prompt_tokens: inputTokens, completion_tokens: 0 },
          })),
        },
        'example-model',
        requestId,
      );
      manager.endPaidRequest(sellerPeerId, requestId, true);
    };

    beforeEach(async () => {
      await newManager({ maxPerRequestUsdc: 0n });
      vi.stubEnv('ANTSEED_DEBUG', '1');
    });

    it('counts and signs an honest one-unit claim for a priced image with no tokens, without a warning, and caps two at one', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { seller, buyer } = halfUnitImage();
      expect(evaluateUnitBilling(seller.unitModel, imageContext(), sixImages)).toBe(1n);
      expect(evaluateUnitBilling(buyer.unitModel, imageContext(), sixImages)).toBe(0n);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      deliverImage('unit-honest', imageBody(6));
      await sellerClaims('unit-honest', 1n, 0n, SIX_IMAGES);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1n);
      expect(signed()).toBe(1n);
      expect(warn).not.toHaveBeenCalled();
      // The cooperative close signs the same 1.
      expect((await manager.buildCloseChannelRequest(sellerPeerId)).cumulativeAmount).toBe('1');

      sent.length = 0;
      deliverImage('unit-over', imageBody(6));
      await sellerClaims('unit-over', 2n, 0n, SIX_IMAGES);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(2n);
      expect(signed()).toBe(2n);
      expect(warn).toHaveBeenCalled();
    });

    it('retires a priced image the seller also prices at zero, so a second positive claim for it is refused', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { buyer } = halfUnitImage();
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      // Both sides price the answer at zero: nothing is owed, and the record is done.
      deliverImage('unit-zero', imageBody(6));
      await sellerClaims('unit-zero', 0n, 0n, SIX_IMAGES);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      await sellerClaims('unit-zero', 1n, 0n, SIX_IMAGES);
      expect(sent, 'signed a claim for a request already settled at zero').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(0n);
    });

    it('gives no allowance to a free image, an answer with no images, or a request with no answer', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { buyer } = halfUnitImage();
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);
      const freeImageModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0, match: { size: '1024x1024' } }],
      };

      deliverImage('free-image', imageBody(6), buyer.tokenPricing, freeImageModel);
      await sellerClaims('free-image', 1n, 0n, SIX_IMAGES);
      expect(sent, 'signed a claim for a free image').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      deliverImage('no-images', imageBody(0));
      await sellerClaims('no-images', 1n, 0n, SIX_IMAGES);
      expect(sent, 'signed a claim for an answer with no images').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      // Cut off with no answer to price.
      manager.beginPaidRequest(sellerPeerId);
      manager.endPaidRequest(sellerPeerId, 'cut-off', false);
      await sellerClaims('cut-off', 1n, 0n, SIX_IMAGES);
      expect(sent, 'signed a claim for a request that was cut off').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      // Never delivered at all.
      await sellerClaims('never-delivered', 1n, 0n, SIX_IMAGES);
      expect(sent, 'signed a claim for a request that was never delivered').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(0n);
    });

    it('caps a fabricated token split on a priced image with no tokens at the one base unit the delivered answer allows', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { seller, buyer } = announceImageService({ inputUsdPerMillion: 0.01428571429, outputUsdPerMillion: 0 }, 0.000000083333334);
      expect(computeCostUsdc(35, 0, seller.tokenPricing, 0)).toBe(1n);
      expect(computeCostUsdc(35, 0, buyer.tokenPricing, 0)).toBe(0n);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      // The answer carried no tokens: the seller claims 2 = 1 for 35 tokens it made up + 1 for the images.
      deliverImage('fabricated-split', imageBody(6));
      await sellerClaims('fabricated-split', 2n, 35n, SIX_IMAGES);
      expect(
        manager.getVerifiedCost(sellerPeerId),
        'verified a rounding unit for tokens the delivered answer did not carry',
      ).toBe(1n);
      expect(sent).toHaveLength(1);
      expect(signed()).toBe(1n);
    });

    it('counts and signs an honest one-unit claim for priced tokens with no unit billing, without a warning, and counts one unit of a two-unit claim', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { seller, buyer } = halfUnitTokens();
      expect(computeCostUsdc(35, 0, seller.tokenPricing, 0)).toBe(1n);
      expect(computeCostUsdc(35, 0, buyer.tokenPricing, 0)).toBe(0n);

      deliverChat('tokens-honest', 35, buyer.tokenPricing);
      await sellerClaims('tokens-honest', 1n, 35n);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1n);
      expect(signed()).toBe(1n);
      expect(warn).not.toHaveBeenCalled();

      // Two units for the same 35 tokens: one counts, and with no overdraft window only that one is signed.
      sent.length = 0;
      deliverChat('tokens-over', 35, buyer.tokenPricing);
      await sellerClaims('tokens-over', 2n, 35n);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(2n);
      expect(signed()).toBe(2n);
    });

    it('gives no allowance to free tokens, or to no tokens at a positive rate', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { buyer } = halfUnitTokens();

      deliverChat('free-tokens', 35, { inputUsdPerMillion: 0, outputUsdPerMillion: 0 });
      await sellerClaims('free-tokens', 1n, 35n);
      expect(sent, 'signed a claim for free tokens').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      deliverChat('no-tokens', 0, buyer.tokenPricing);
      await sellerClaims('no-tokens', 1n, 0n);
      expect(sent, 'signed a claim for an answer with no tokens').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(0n);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('with costToleranceMultiplier set to %s, gives no allowance to a priced part that rounds to zero', async (multiplier) => {
      await newManager({ costToleranceMultiplier: multiplier, maxPerRequestUsdc: 0n });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { buyer } = announceImageService({ inputUsdPerMillion: 0.01428571429, outputUsdPerMillion: 0 }, 0.000000083333334);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      deliverImage('invalid-tolerance-unit', imageBody(6));
      await sellerClaims('invalid-tolerance-unit', 1n, 0n, SIX_IMAGES);
      deliverImage('invalid-tolerance-hybrid', imageBody(6, { input_tokens: 35, output_tokens: 0 }));
      await sellerClaims('invalid-tolerance-hybrid', 1n, 35n, SIX_IMAGES);
      deliverChat('invalid-tolerance-tokens', 35, buyer.tokenPricing);
      await sellerClaims('invalid-tolerance-tokens', 1n, 35n);

      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(0n);
    });
  });
});
