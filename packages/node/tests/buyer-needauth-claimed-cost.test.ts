import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { estimateCostFromBytes } from '../src/payments/pricing.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { identityFromPrivateKeyHex, type Identity } from '../src/p2p/identity.js';
import { toPeerId } from '../src/types/peer.js';
import { captureUnitBillingContext, computeCostUsdc, usageForBilling, type ServicePricing } from '@antseed/buyer-core';
import { evaluateUnitBilling, type UnitBillingModelV1 } from '@antseed/protocol/billing';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { computeOneOffChannelPlan, type NeedAuthPayload, type SpendingAuthPayload } from '@antseed/protocol/messages';
import { decodeMetadata, encodeMetadata } from '../src/discovery/metadata-codec.js';
import { METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';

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
/** Both sides price the same usage with the same function: at most one base unit apart. */
const ROUNDING = 1n;

const peerId = (name: string): string => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);

/**
 * How far a seller's claimed cost is believed. A response whose body carried
 * usage is priced by the buyer from that usage, and the seller prices the same
 * usage with the same function: an honest seller claims the buyer's cost, or
 * one base unit above it from 32-bit float price rounding, and nothing above
 * that counts as verified. A response with no usage in its body is priced by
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

  const newManager = async (overrides: Partial<BuyerPaymentConfig> = {}): Promise<void> => {
    // The seller asks for a per-request budget of $0.01, or the whole window when it is smaller.
    const window = overrides.maxPerRequestUsdc ?? WINDOW;
    const minBudget = window < 10_000n ? window : 10_000n;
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
    channelId = await manager.authorizeSpending(sellerPeerId, mux, minBudget, RESERVE, PRICING);
    expect(channelId).not.toBe('');
    await manager.handleAuthAck(sellerPeerId, { channelId });
    sent.length = 0;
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
  const deliver = (requestId: string, cost: bigint): void => {
    manager.beginPaidRequest(sellerPeerId);
    manager.recordDeliveredResponse(sellerPeerId, requestId, {
      costUsdc: cost,
      service: 'example-model',
      usage: { inputTokens: cost, cachedInputTokens: 0n, outputTokens: 0n },
    });
    manager.endPaidRequest(sellerPeerId, requestId, true);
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
  ): Promise<void> => manager.handleNeedAuth(sellerPeerId, {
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
    ...(billingUsage ? { billingUsage } : {}),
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

    it('counts and signs a claim one base unit above the buyer\'s cost, without a warning: announced prices are 32-bit floats', async () => {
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

  describe('a NeedAuth whose cost is above what its own tokens price to (an upward reprice mid-channel)', () => {
    it('a 1.25x claim is not refused: verified cost is capped at the buyer\'s cost and the rest signed inside the overdraft window', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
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

    it('accepts an honest hybrid token+unit claim when float32 metadata quantization rounds both components up by one base unit, and refuses one base unit higher', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { seller, buyer } = announceImageService({ inputUsdPerMillion: 10.00250000025, outputUsdPerMillion: 0 }, 0.0400005);
      const context = imageContext();
      const sellerTokenCost = computeCostUsdc(200, 0, seller.tokenPricing, 0);
      const sellerUnitCost = evaluateUnitBilling(seller.unitModel, context, { units: { output_images: 1 } });
      const buyerTokenCost = computeCostUsdc(200, 0, buyer.tokenPricing, 0);
      const buyerUnitCost = evaluateUnitBilling(buyer.unitModel, context, { units: { output_images: 1 } });
      expect(sellerTokenCost).toBe(2_001n);
      expect(buyerTokenCost).toBe(2_000n);
      expect(sellerUnitCost).toBe(40_001n);
      expect(buyerUnitCost).toBe(40_000n);

      const sellerTotalCost = sellerTokenCost + sellerUnitCost;
      expect(sellerTotalCost).toBe(42_002n);

      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);
      const imageResponseBody = imageBody(1, { input_tokens: 200, output_tokens: 0 });

      // Honest hybrid claim (42,002 = 2,001 + 40,001 vs buyer's 42,000 = 2,000 + 40,000).
      deliverImage('hybrid-honest', imageResponseBody);
      await sellerClaims('hybrid-honest', sellerTotalCost, 200n, ONE_IMAGE);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(42_002n);
      expect(signed()).toBe(42_002n);
      expect(warn).not.toHaveBeenCalled();

      // One base unit above both components' rounding allowance (42,003) is refused.
      sent.length = 0;
      deliverImage('hybrid-over', imageResponseBody);
      await sellerClaims('hybrid-over', 42_003n, 200n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(42_002n);

      // Pure unit charge (0 tokens) still gets only one base unit of rounding: 40,002 is refused.
      deliverImage('unit-only-over', imageBody(1));
      await sellerClaims('unit-only-over', 40_002n, 0n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(42_002n);

      // A seller cannot fabricate a token+unit split to gain a second rounding unit of verified cost
      // on a pure-unit response: verified cost is capped at 80,001 while the 1 excess unit draws from the overdraft window.
      deliverImage('two-images-fake-split', imageBody(2), PRICING, IMAGE_MODEL);
      await sellerClaims('two-images-fake-split', 80_002n, 40_000n, ONE_IMAGE);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(42_002n + 80_001n);
      expect(signed()).toBe(42_002n + 80_002n);
    });

    it('keeps one base unit of rounding for a priced hybrid component that float32 metadata quantization rounds to zero on the buyer, and none for a free one', async () => {
      vi.stubEnv('ANTSEED_DEBUG', '1');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const context = imageContext();
      const oneImage = { units: { output_images: 1 } };

      // 25 fresh tokens at $0.02 per million are half a base unit: the seller's
      // configured rate rounds them up to 1, the buyer's float32 rate down to 0.
      const tokensRoundDown = announceImageService({ inputUsdPerMillion: 0.02, outputUsdPerMillion: 0 }, 0.0400005);
      expect(computeCostUsdc(25, 0, tokensRoundDown.seller.tokenPricing, 0)).toBe(1n);
      expect(computeCostUsdc(25, 0, tokensRoundDown.buyer.tokenPricing, 0)).toBe(0n);
      expect(evaluateUnitBilling(tokensRoundDown.seller.unitModel, context, oneImage)).toBe(40_001n);
      expect(evaluateUnitBilling(tokensRoundDown.buyer.unitModel, context, oneImage)).toBe(40_000n);
      const deliverImage = imageDeliverer(tokensRoundDown.buyer.tokenPricing, tokensRoundDown.buyer.unitModel);
      const twentyFiveTokensBody = imageBody(1, { input_tokens: 25, output_tokens: 0 });

      // The honest claim (40,002 = 1 + 40,001 vs the buyer's 40,000 = 0 + 40,000) is counted and signed in full.
      deliverImage('token-rounds-to-zero', twentyFiveTokensBody);
      await sellerClaims('token-rounds-to-zero', 40_002n, 25n, ONE_IMAGE);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(40_002n);
      expect(signed()).toBe(40_002n);
      expect(warn).not.toHaveBeenCalled();
      // The cooperative close signs the same 40,002.
      expect((await manager.buildCloseChannelRequest(sellerPeerId)).cumulativeAmount).toBe('40002');

      // One base unit above both components' rounding allowance (40,003) is refused.
      sent.length = 0;
      deliverImage('token-rounds-to-zero-over', twentyFiveTokensBody);
      await sellerClaims('token-rounds-to-zero-over', 40_003n, 25n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(40_002n);

      // An image at $0.0000005 is half a base unit: the seller rounds it up to
      // 1, the buyer's float32 price down to 0, beside a token part that both
      // round to a positive cost.
      const unitRoundsDown = announceImageService({ inputUsdPerMillion: 10.00250000025, outputUsdPerMillion: 0 }, 0.0000005);
      expect(computeCostUsdc(200, 0, unitRoundsDown.seller.tokenPricing, 0)).toBe(2_001n);
      expect(computeCostUsdc(200, 0, unitRoundsDown.buyer.tokenPricing, 0)).toBe(2_000n);
      expect(evaluateUnitBilling(unitRoundsDown.seller.unitModel, context, oneImage)).toBe(1n);
      expect(evaluateUnitBilling(unitRoundsDown.buyer.unitModel, context, oneImage)).toBe(0n);
      const deliverCheapImage = imageDeliverer(unitRoundsDown.buyer.tokenPricing, unitRoundsDown.buyer.unitModel);
      const twoHundredTokensBody = imageBody(1, { input_tokens: 200, output_tokens: 0 });

      // The honest claim (2,002 = 2,001 + 1 vs the buyer's 2,000 = 2,000 + 0) is counted and signed in full.
      let verifiedBefore = manager.getVerifiedCost(sellerPeerId);
      let signedBefore = signed();
      warn.mockClear();
      deliverCheapImage('unit-rounds-to-zero', twoHundredTokensBody);
      await sellerClaims('unit-rounds-to-zero', 2_002n, 200n, ONE_IMAGE);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verifiedBefore + 2_002n);
      expect(signed()).toBe(signedBefore + 2_002n);
      expect(warn).not.toHaveBeenCalled();

      // One base unit above both components' rounding allowance (2,003) is refused.
      sent.length = 0;
      verifiedBefore = manager.getVerifiedCost(sellerPeerId);
      deliverCheapImage('unit-rounds-to-zero-over', twoHundredTokensBody);
      await sellerClaims('unit-rounds-to-zero-over', 2_003n, 200n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verifiedBefore);

      // Both priced parts round to zero on the buyer: the honest claim
      // (2 = 1 + 1 vs the buyer's 0 = 0 + 0) is counted and signed in full,
      // and one base unit more (3) is refused.
      const bothRoundDown = announceImageService({ inputUsdPerMillion: 0.02, outputUsdPerMillion: 0 }, 0.0000005);
      expect(computeCostUsdc(25, 0, bothRoundDown.seller.tokenPricing, 0)).toBe(1n);
      expect(computeCostUsdc(25, 0, bothRoundDown.buyer.tokenPricing, 0)).toBe(0n);
      expect(evaluateUnitBilling(bothRoundDown.seller.unitModel, context, oneImage)).toBe(1n);
      expect(evaluateUnitBilling(bothRoundDown.buyer.unitModel, context, oneImage)).toBe(0n);
      const deliverZeroImage = imageDeliverer(bothRoundDown.buyer.tokenPricing, bothRoundDown.buyer.unitModel);
      verifiedBefore = manager.getVerifiedCost(sellerPeerId);
      signedBefore = signed();
      sent.length = 0;
      warn.mockClear();
      deliverZeroImage('both-round-to-zero', twentyFiveTokensBody);
      await sellerClaims('both-round-to-zero', 2n, 25n, ONE_IMAGE);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verifiedBefore + 2n);
      expect(signed()).toBe(signedBefore + 2n);
      expect(warn).not.toHaveBeenCalled();

      sent.length = 0;
      verifiedBefore = manager.getVerifiedCost(sellerPeerId);
      deliverZeroImage('both-round-to-zero-over', twentyFiveTokensBody);
      await sellerClaims('both-round-to-zero-over', 3n, 25n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verifiedBefore);

      // Free tokens price to zero on both sides: the image keeps its one base
      // unit of rounding and the tokens get none, so 40,002 is refused.
      verifiedBefore = manager.getVerifiedCost(sellerPeerId);
      deliverImage('free-tokens', twentyFiveTokensBody, { inputUsdPerMillion: 0, outputUsdPerMillion: 0 });
      await sellerClaims('free-tokens', 40_002n, 25n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verifiedBefore);

      // A paid output rate does not make free input tokens a priced component when no output tokens were reported.
      deliverImage('free-input-tokens', twentyFiveTokensBody, { inputUsdPerMillion: 0, outputUsdPerMillion: 10 });
      await sellerClaims('free-input-tokens', 40_002n, 25n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verifiedBefore);

      // A positive token rate gives no allowance for zero tokens.
      deliverImage('no-tokens', imageBody(1, { input_tokens: 0, output_tokens: 0 }));
      await sellerClaims('no-tokens', 40_002n, 0n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(verifiedBefore);

      // A seller cannot fabricate 25 tokens on an answer that carried none to
      // gain a second rounding unit of verified cost: the buyer's own cost of
      // the delivered answer caps it at 40,001, and the 1 excess unit draws
      // from the overdraft window.
      signedBefore = signed();
      deliverImage('fabricated-tokens', imageBody(1));
      await sellerClaims('fabricated-tokens', 40_002n, 25n, ONE_IMAGE);
      expect(sent).toHaveLength(1);
      expect(
        manager.getVerifiedCost(sellerPeerId) - verifiedBefore,
        'verified a rounding unit for tokens the delivered answer did not carry',
      ).toBe(40_001n);
      expect(signed()).toBe(signedBefore + 40_002n);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('with costToleranceMultiplier set to %s, refuses a priced hybrid component that rounds to zero on the buyer', async (multiplier) => {
      await newManager({ costToleranceMultiplier: multiplier });
      vi.stubEnv('ANTSEED_DEBUG', '1');
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { buyer } = announceImageService({ inputUsdPerMillion: 0.02, outputUsdPerMillion: 0 }, 0.0400005);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);
      deliverImage('invalid-tolerance', imageBody(1, { input_tokens: 25, output_tokens: 0 }));
      await sellerClaims('invalid-tolerance', 40_002n, 25n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });
  });

  /**
   * A charge with one priced part (an image, or tokens) that the seller's
   * configured price rounds to one base unit and the buyer's 32-bit float
   * price rounds to zero, on a channel with no overdraft window: only cost the
   * buyer verifies can be signed.
   */
  describe('a single priced part that rounds to zero on the buyer, with no overdraft window', () => {
    const oneImage = { units: { output_images: 1 } };
    /** Half a base unit per image, beside $1 per million tokens. */
    const halfUnitImage = () => announceImageService(PRICING, 0.0000005);
    /** 25 fresh tokens at $0.02 per million are half a base unit, beside a $0.04 image. */
    const halfUnitTokens = () => announceImageService({ inputUsdPerMillion: 0.02, outputUsdPerMillion: 0 }, 0.0400005);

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

    it('counts and signs an honest one-unit claim for a priced image with no tokens, without a warning, and refuses two', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { seller, buyer } = halfUnitImage();
      expect(evaluateUnitBilling(seller.unitModel, imageContext(), oneImage)).toBe(1n);
      expect(evaluateUnitBilling(buyer.unitModel, imageContext(), oneImage)).toBe(0n);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      deliverImage('unit-honest', imageBody(1));
      await sellerClaims('unit-honest', 1n, 0n, ONE_IMAGE);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1n);
      expect(signed()).toBe(1n);
      expect(warn).not.toHaveBeenCalled();
      // The cooperative close signs the same 1.
      expect((await manager.buildCloseChannelRequest(sellerPeerId)).cumulativeAmount).toBe('1');

      sent.length = 0;
      deliverImage('unit-over', imageBody(1));
      await sellerClaims('unit-over', 2n, 0n, ONE_IMAGE);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1n);
      expect(signed()).toBe(1n);
    });

    it('gives no allowance to a free image, an answer with no images, or a request with no answer', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { buyer } = halfUnitImage();
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);
      const freeImageModel: UnitBillingModelV1 = {
        version: 1,
        components: [{ unit: 'output_images', priceUsd: 0, match: { size: '1024x1024' } }],
      };

      deliverImage('free-image', imageBody(1), buyer.tokenPricing, freeImageModel);
      await sellerClaims('free-image', 1n, 0n, ONE_IMAGE);
      expect(sent, 'signed a claim for a free image').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      deliverImage('no-images', imageBody(0));
      await sellerClaims('no-images', 1n, 0n, ONE_IMAGE);
      expect(sent, 'signed a claim for an answer with no images').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      // Cut off with no answer to price.
      manager.beginPaidRequest(sellerPeerId);
      manager.endPaidRequest(sellerPeerId, 'cut-off', false);
      await sellerClaims('cut-off', 1n, 0n, ONE_IMAGE);
      expect(sent, 'signed a claim for a request that was cut off').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

      // Never delivered at all.
      await sellerClaims('never-delivered', 1n, 0n, ONE_IMAGE);
      expect(sent, 'signed a claim for a request that was never delivered').toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(0n);
    });

    it('caps a fabricated token split on a priced image with no tokens at the one base unit the delivered answer allows', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { seller, buyer } = announceImageService({ inputUsdPerMillion: 0.02, outputUsdPerMillion: 0 }, 0.0000005);
      expect(computeCostUsdc(25, 0, seller.tokenPricing, 0)).toBe(1n);
      expect(computeCostUsdc(25, 0, buyer.tokenPricing, 0)).toBe(0n);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      // The answer carried no tokens: the seller claims 2 = 1 for 25 tokens it made up + 1 for the image.
      deliverImage('fabricated-split', imageBody(1));
      await sellerClaims('fabricated-split', 2n, 25n, ONE_IMAGE);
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
      expect(computeCostUsdc(25, 0, seller.tokenPricing, 0)).toBe(1n);
      expect(computeCostUsdc(25, 0, buyer.tokenPricing, 0)).toBe(0n);

      deliverChat('tokens-honest', 25, buyer.tokenPricing);
      await sellerClaims('tokens-honest', 1n, 25n);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1n);
      expect(signed()).toBe(1n);
      expect(warn).not.toHaveBeenCalled();

      // Two units for the same 25 tokens: one counts, and with no overdraft window only that one is signed.
      sent.length = 0;
      deliverChat('tokens-over', 25, buyer.tokenPricing);
      await sellerClaims('tokens-over', 2n, 25n);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(2n);
      expect(signed()).toBe(2n);
    });

    it('gives no allowance to free tokens, or to no tokens at a positive rate', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { buyer } = halfUnitTokens();

      deliverChat('free-tokens', 25, { inputUsdPerMillion: 0, outputUsdPerMillion: 0 });
      await sellerClaims('free-tokens', 1n, 25n);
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
      const { buyer } = announceImageService({ inputUsdPerMillion: 0.02, outputUsdPerMillion: 0 }, 0.0000005);
      const deliverImage = imageDeliverer(buyer.tokenPricing, buyer.unitModel);

      deliverImage('invalid-tolerance-unit', imageBody(1));
      await sellerClaims('invalid-tolerance-unit', 1n, 0n, ONE_IMAGE);
      deliverImage('invalid-tolerance-hybrid', imageBody(1, { input_tokens: 25, output_tokens: 0 }));
      await sellerClaims('invalid-tolerance-hybrid', 1n, 25n, ONE_IMAGE);
      deliverChat('invalid-tolerance-tokens', 25, buyer.tokenPricing);
      await sellerClaims('invalid-tolerance-tokens', 1n, 25n);

      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(0n);
    });
  });
});
