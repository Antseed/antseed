import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { estimateCostFromBytes } from '../src/payments/pricing.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import { announcedServicePricing, captureUnitBillingContext, computeCostUsdc, usageForBilling } from '@antseed/buyer-core';
import { evaluateUnitBilling } from '@antseed/protocol/billing';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { computeOneOffChannelPlan, type NeedAuthPayload, type SpendingAuthPayload } from '@antseed/protocol/messages';

/** maxPerRequestUsdc: the most the buyer signs beyond cost it has verified ($0.05). */
const WINDOW = 50_000n;
/** maxReserveAmountUsdc: one reserve step ($1.00), large enough that no top-up runs. */
const RESERVE = 1_000_000n;
/** The buyer's whole deposit ($10.00). */
const DEPOSIT = 10_000_000n;
/** $1 per million tokens: N tokens price to exactly N base units. */
const PRICING = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
/** The buyer's own cost of each response, from the usage in the response body ($0.10). */
const OWN_COST = 100_000n;
/** What a cheating seller claims for it: just under 1.4x the buyer's own cost. */
const INFLATED = 139_000n;
/** What a claim may be above the buyer's cost: both parts rounding up, and a float32 price (costs below $8.39). */
const ROUNDING = 3n;

const peerId = (name: string): string => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);

/**
 * How far a seller's claimed cost is believed. A response whose body carried
 * usage is priced by the buyer from that usage, and the seller prices the same
 * usage with the same function: an honest seller claims the buyer's cost, give
 * or take rounding, and nothing above that counts as verified. A chat answer with
 * no usage in its body is priced by the same estimate a current seller bills
 * by, from the same request and answer, and is held to the same limit on a
 * NeedAuth. Only signPerRequestAuth called with no token counts at all, which
 * counts raw bytes, keeps the wider 1.4x fallback tolerance.
 */
describe('BuyerPaymentManager: claimed cost against the buyer\'s own cost', () => {
  let tempDir: string;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let sent: SpendingAuthPayload[];
  let mux: PaymentMux;
  let sellerPeerId: string;
  let channelId: string;
  let previousDebug: string | undefined;
  let identity: Identity;

  const newManager = async (overrides: Partial<BuyerPaymentConfig> = {}): Promise<void> => {
    const privateKey = randomBytes(32);
    const wallet = new Wallet('0x' + bytesToHex(privateKey));
    identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey, wallet };
    manager = new BuyerPaymentManager(identity, {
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
      ...overrides,
    }, store);
    vi.spyOn(manager, 'getBalance').mockImplementation(async () => ({ available: DEPOSIT - RESERVE, reserved: RESERVE }));
    manager.setChannelDepositReader(async () => RESERVE);
    channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, RESERVE, PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    sent.length = 0;
  };

  beforeEach(async () => {
    previousDebug = process.env['ANTSEED_DEBUG'];
    tempDir = mkdtempSync(join(tmpdir(), 'buyer-needauth-claimed-cost-'));
    store = new ChannelStore(tempDir);
    sent = [];
    mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;
    sellerPeerId = peerId('example-seller');
    await newManager();
  });

  afterEach(() => {
    if (previousDebug === undefined) delete process.env['ANTSEED_DEBUG'];
    else process.env['ANTSEED_DEBUG'] = previousDebug;
    vi.restoreAllMocks();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const signed = (): bigint => manager.getCumulativeAmount(sellerPeerId);

  /** The buyer sent a paid request and priced its response at `cost` from the usage in its body. */
  const deliver = (requestId: string, cost: bigint): void => {
    manager.beginPaidRequest(sellerPeerId);
    manager.recordDeliveredResponse(sellerPeerId, requestId, {
      costUsdc: cost,
      service: 'example-model',
      usage: { inputTokens: cost, cachedInputTokens: 0n, outputTokens: 0n },
    });
    manager.endPaidRequest(sellerPeerId, requestId, true);
  };

  /** The seller's post-response NeedAuth: `cost` for `requestId`, with token fields for `tokens` input tokens. */
  const sellerClaims = (requestId: string, cost: bigint, tokens: bigint = cost): Promise<void> => manager.handleNeedAuth(sellerPeerId, {
    channelId,
    requestId,
    lastRequestCost: cost.toString(),
    inputTokens: tokens.toString(),
    freshInputTokens: tokens.toString(),
    cachedInputTokens: '0',
    outputTokens: '0',
    requiredCumulativeAmount: (signed() + cost).toString(),
    currentAcceptedCumulative: signed().toString(),
    deposit: RESERVE.toString(),
  } satisfies NeedAuthPayload, mux);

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

    it('signPerRequestAuth caps a 1.39x claim on reported tokens at the buyer\'s cost plus rounding', async () => {
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: new Uint8Array(0),
        outputBytes: new Uint8Array(0),
        sellerClaimedCost: INFLATED,
        reportedInputTokens: OWN_COST,
        reportedOutputTokens: 0n,
        service: 'example-model',
      });
      expect(BigInt(payload.cumulativeAmount)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(OWN_COST + ROUNDING);
    });

    it('an honest claim of exactly the buyer\'s cost is counted and signed in full', async () => {
      deliver('honest', OWN_COST);
      await sellerClaims('honest', OWN_COST);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST);
      expect(signed()).toBe(OWN_COST);
    });

    it('counts and signs a claim above the buyer\'s cost by no more than rounding, without a warning: announced prices are 32-bit floats', async () => {
      process.env['ANTSEED_DEBUG'] = '1';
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

  describe('a NeedAuth whose cost is above what its own tokens price to (an upward reprice mid-channel)', () => {
    it('a 1.25x claim is not refused: verified cost is capped at the buyer\'s cost and the rest signed inside the overdraft window', async () => {
      process.env['ANTSEED_DEBUG'] = '1';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      deliver('reprice', OWN_COST);
      await sellerClaims('reprice', 125_000n, OWN_COST);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(125_000n);
      expect(BigInt(sent[0]!.cumulativeAmount)).toBe(125_000n);

      const lines = warn.mock.calls.map((args) => args.map(String).join(' '));
      const capLine = lines.find((line) => line.includes('claims 125000') && line.includes('reprice'));
      expect(capLine, `no over-claim warning in: ${lines.join('\n')}`).toBeDefined();
      expect(capLine).toContain(`${sellerPeerId.slice(0, 12)}...`);
      expect(capLine).not.toContain(sellerPeerId);
      expect(capLine).toContain(String(OWN_COST + ROUNDING));
      expect(capLine).not.toMatch(/0x[0-9a-f]{64}/i);
    });

    it('a 1.5x claim is not refused, and a second one stays bounded by the overdraft window', async () => {
      deliver('first', OWN_COST);
      await sellerClaims('first', 150_000n, OWN_COST);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);
      expect(signed()).toBe(150_000n);

      deliver('second', OWN_COST);
      await sellerClaims('second', 150_000n, OWN_COST);
      const verified = manager.getVerifiedCost(sellerPeerId);
      expect(verified).toBe(2n * (OWN_COST + ROUNDING));
      expect(signed()).toBeLessThanOrEqual(verified + WINDOW);
    });

    it('a claim above both its own tokens\' price and the buyer\'s cost is counted at the lower, with one warning naming the claim as sent', async () => {
      process.env['ANTSEED_DEBUG'] = '1';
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

    it('refuses a unit-billed image claim above the buyer\'s price plus rounding, and pays the buyer\'s price at its own signing', async () => {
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
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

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
      expect(BigInt(payload.cumulativeAmount)).toBe(40_000n);
    });

    it('accepts honest image claims whose token part prices higher at the price the seller configured than at its float32', async () => {
      // More digits than a float32 holds: the buyer reads the token price back slightly lower.
      const configured = { inputUsdPerMillion: 1.00000005, outputUsdPerMillion: 1.00000005 };
      const announced = announcedServicePricing(configured);
      const claimImage = async (id: string, tokens: number, images: number): Promise<{ claim: bigint; own: bigint }> => {
        const units = { output_images: images };
        const unitModel = { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.04 }] };
        const context = { sellerPeerId, provider: 'openai', service: 'example-image', serviceApiProtocol: 'openai-images' as const };
        const imageCost = evaluateUnitBilling(unitModel, context, { units });
        const claim = computeCostUsdc(tokens, 0, configured) + imageCost;
        const own = computeCostUsdc(tokens, 0, announced) + imageCost;
        manager.trackRequestBilling(id, {
          context, requestFacts: { kind: 'image', image: {} }, unitModel, tokenPricing: announced,
        });
        manager.recordObservedUnitUsage(id, { units });
        manager.recordDeliveredResponse(sellerPeerId, id, { costUsdc: own });
        await manager.handleNeedAuth(sellerPeerId, {
          channelId,
          requestId: id,
          requiredCumulativeAmount: (signed() + claim).toString(),
          currentAcceptedCumulative: signed().toString(),
          deposit: RESERVE.toString(),
          lastRequestCost: claim.toString(),
          inputTokens: String(tokens),
          freshInputTokens: String(tokens),
          cachedInputTokens: '0',
          outputTokens: '0',
          billingUsage: { version: 1, units: { output_images: String(images) } },
        }, mux);
        return { claim, own };
      };
      // A token cost so large that its own price error exceeds the image's allowance.
      const large = await claimImage('large-tokens', 90_000_000, 1);
      expect(large.claim - large.own).toBeGreaterThan(3n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(large.claim);

      // No image delivered: the whole difference is token rounding.
      const none = await claimImage('no-image', 15_000_000, 0);
      expect(none.claim - none.own).toBeGreaterThan(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(large.claim + none.claim);
    });

    it('refuses a one-off video NeedAuth whose reported seconds price below the video\'s price, and signs the honest report', async () => {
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
      const needAuth = (seconds: string): NeedAuthPayload => ({
        channelId: oneOff,
        requestId: 'video-retrieve',
        requiredCumulativeAmount: '800000',
        currentAcceptedCumulative: '0',
        deposit: '800000',
        lastRequestCost: '800000',
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { video_seconds: seconds } },
      });

      // 6 of the 8 seconds price to $0.60: the $0.80 charge is above that.
      await manager.handleNeedAuth(sellerPeerId, needAuth('6'), mux);
      expect(sent, 'signed a video charge its own report prices lower').toHaveLength(0);

      await manager.handleNeedAuth(sellerPeerId, needAuth('8'), mux);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.cumulativeAmount).toBe('800000');
    });
  });
});
