import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { identityFromPrivateKeyHex, type Identity } from '../src/p2p/identity.js';
import { toPeerId } from '../src/types/peer.js';
import { announcedPrice, announcedServicePricing, captureUnitBillingContext, computeCostUsdc, usageForBilling } from '@antseed/buyer-core';
import { usdToMicroUsdc } from '@antseed/protocol/billing';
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
/** What a token claim may be above the buyer's cost, for rounding (costs below $8.39). */
const ROUNDING = 1n;

const peerId = (name: string): string => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);

/**
 * How far a seller's claimed cost is believed. A response whose body carried
 * usage is priced by the buyer from that usage, and the seller prices the same
 * usage with the same function: an honest seller claims the buyer's cost, give
 * or take rounding, and nothing above that counts as verified. A chat answer with
 * no usage in its body is priced by the same estimate a current seller bills
 * by, from the same request and answer, and is held to the same limit on a
 * NeedAuth.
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
    identity = identityFromPrivateKeyHex(randomBytes(32).toString('hex'));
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

  it('with costToleranceMultiplier set to 1, its default, still counts and signs an honest claim that differs by rounding', async () => {
    await newManager({ costToleranceMultiplier: 1 });
    deliver('explicit-default', OWN_COST);
    await sellerClaims('explicit-default', OWN_COST + ROUNDING, OWN_COST);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(OWN_COST + ROUNDING);
    expect(signed()).toBe(OWN_COST + ROUNDING);
  });

  describe('a response whose body carried no usage', () => {
    const enc = new TextEncoder();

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

    it('a 1.5x claim is refused and signs nothing: the ceiling on a claim against its own tokens is still 1.4x', async () => {
      deliver('refused', OWN_COST);
      await sellerClaims('refused', 150_000n, OWN_COST);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });
  });

  describe('unit-billed claims', () => {
    /** An 8-second video at $0.10 a second: $0.80. */
    const videoBillingEntry = (requestId: string) => {
      const unitModel = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.1 }] };
      const captured = captureUnitBillingContext({
        sellerPeerId,
        provider: 'venice',
        service: 'example-video',
        serviceApiProtocol: 'venice-video',
        request: {
          requestId,
          method: 'POST',
          path: '/api/v1/video/queue',
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ model: 'example-video', prompt: 'An ant', duration: '8s' })),
        },
      });
      return { context: captured.context, requestFacts: captured.requestFacts, estimatedCostUsdc: 800_000n, unitModel };
    };

    it('refuses a video claim above its advertised price, even with a configured tolerance of 1.4', async () => {
      await newManager({ costToleranceMultiplier: 1.4 });
      manager.trackRequestBilling('video', videoBillingEntry('video'));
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

    it('a claim for an image answer that delivered nothing verifies nothing, and is signed only inside the overdraft window', async () => {
      trackImage('image-none');
      manager.recordObservedUnitUsage('image-none', { units: { output_images: 0 } });
      // No image and no tokens: the buyer prices the answer at zero, whatever the seller reports.
      manager.recordDeliveredResponse(sellerPeerId, 'image-none', { costUsdc: 0n });
      const claim = WINDOW + 10_000n;
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'image-none',
        requiredCumulativeAmount: claim.toString(),
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: claim.toString(),
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: '1' } },
      }, mux);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(WINDOW);
    });

    it('refuses a unit-billed image claim above the price of the usage it reports, and pays the buyer\'s price at its own signing', async () => {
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

    /** An image answer the buyer prices at `buyer` prices, and the seller's NeedAuth for `claim`. */
    const claimImage = async (requestId: string, answer: {
      claim: bigint; own: bigint; reportedTokens: number; images: number; imagePrice: number; tokenPricing: typeof PRICING; allCached?: boolean;
    }): Promise<void> => {
      const units = { output_images: answer.images };
      const cachedTokens = answer.allCached ? answer.reportedTokens : 0;
      manager.trackRequestBilling(requestId, {
        context: { sellerPeerId, provider: 'openai', service: 'example-image', serviceApiProtocol: 'openai-images' },
        requestFacts: { kind: 'image', image: {} },
        unitModel: { version: 1, components: [{ unit: 'output_images', priceUsd: answer.imagePrice }] },
        tokenPricing: answer.tokenPricing,
      });
      manager.recordObservedUnitUsage(requestId, { units });
      manager.recordDeliveredResponse(sellerPeerId, requestId, {
        costUsdc: answer.own,
        usage: { inputTokens: BigInt(answer.reportedTokens), cachedInputTokens: BigInt(cachedTokens), outputTokens: 0n, unitUsage: { units } },
      });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId,
        requiredCumulativeAmount: (signed() + answer.claim).toString(),
        currentAcceptedCumulative: signed().toString(),
        deposit: RESERVE.toString(),
        lastRequestCost: answer.claim.toString(),
        inputTokens: String(answer.reportedTokens),
        freshInputTokens: String(answer.reportedTokens - cachedTokens),
        cachedInputTokens: String(cachedTokens),
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: String(answer.images) } },
      }, mux);
    };

    it.each([
      { name: 'both parts round up', tokens: 23, tokenPrice: 0.06521739173913044, images: 1, imagePrice: 0.06250750000001, excess: 2n },
      { name: 'a token cost large enough for its float32 price to matter', tokens: 90_000_000, tokenPrice: 1.00000005, images: 1, imagePrice: 0.04, excess: 5n },
      { name: 'both parts round up, the tokens from zero at the buyer', tokens: 23, tokenPrice: 0.02173913045652174, images: 1, imagePrice: 0.06250750000001, excess: 2n },
      { name: 'only the token part rounds up, with no image delivered', tokens: 23, tokenPrice: 0.06521739173913044, images: 0, imagePrice: 0.04, excess: 1n },
    ])('counts an honest image claim in full: $name', async ({ tokens, tokenPrice, images, imagePrice, excess }) => {
      // The seller prices with the values it configured, the buyer with what their float32 reads back as.
      const configured = { inputUsdPerMillion: tokenPrice, outputUsdPerMillion: tokenPrice };
      const announced = announcedServicePricing(configured);
      const claim = computeCostUsdc(tokens, 0, configured) + usdToMicroUsdc(images * imagePrice);
      const own = computeCostUsdc(tokens, 0, announced) + usdToMicroUsdc(images * announcedPrice(imagePrice));
      expect(claim - own).toBe(excess);
      await claimImage('honest-image', { claim, own, reportedTokens: tokens, images, imagePrice: announcedPrice(imagePrice), tokenPricing: announced });
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(claim);
    });

    it('an image claim with more tokens than the response shows is verified up to the buyer\'s cost, and the rest signed inside the overdraft window', async () => {
      // One $0.04 image and 1,000 tokens cost 41,000; the seller reports 16,000 tokens and claims 56,000.
      await claimImage('image-tokens-inflated', { claim: 56_000n, own: 41_000n, reportedTokens: 16_000, images: 1, imagePrice: 0.04, tokenPricing: PRICING });
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(41_002n);
      expect(signed()).toBe(56_000n);
    });

    it.each([
      { name: 'tokens but no image', images: 0, imagePrice: 0.04, tokenPricing: PRICING },
      { name: 'an image and free tokens', images: 1, imagePrice: 0.000001, tokenPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      { name: 'tokens and a free image', images: 1, imagePrice: 0, tokenPricing: PRICING },
      { name: 'an image and free cache hits', images: 1, imagePrice: 0.000001, tokenPricing: { ...PRICING, cachedInputUsdPerMillion: 0 }, allCached: true },
    ])('an image answer billed for one part has one rounded part: $name', async ({ images, imagePrice, tokenPricing, allCached }) => {
      await claimImage('one-part', { claim: 3n, own: 1n, reportedTokens: 1, images, imagePrice, tokenPricing, allCached });
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(sent).toHaveLength(0);
    });

    it.each([[2n, 2n], [3n, 0n]])('a one-unit ranking has one rounded part: a claim of %s verifies %s', async (claim, verified) => {
      const units = { completed_requests: 1 };
      manager.trackRequestBilling('ranking', {
        context: { sellerPeerId, provider: 'example', service: 'example-ranker', serviceApiProtocol: 'irp-suggest', unitLimits: units },
        requestFacts: { kind: 'routing', protocol: 'irp-suggest', candidateIds: ['a'] },
        unitModel: { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.000001 }] },
      });
      manager.recordObservedUnitUsage('ranking', { units });
      manager.recordDeliveredResponse(sellerPeerId, 'ranking', { costUsdc: 1n, usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n, unitUsage: { units } } });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'ranking',
        requiredCumulativeAmount: claim.toString(),
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: claim.toString(),
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { completed_requests: '1' } },
      }, mux);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verified);
      expect(signed()).toBe(verified);
    });

    it('refuses a one-off video NeedAuth whose reported seconds price below the video\'s price, and signs the honest report', async () => {
      const entry = videoBillingEntry('video-create');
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
