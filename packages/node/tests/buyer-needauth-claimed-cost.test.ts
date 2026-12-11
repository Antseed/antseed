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
import { captureUnitBillingContext, computeCostUsdc, usageForBilling } from '@antseed/buyer-core';
import { evaluateUnitBilling } from '@antseed/protocol/billing';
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

      const originalMetadata: PeerMetadata = {
        peerId: toPeerId(sellerPeerId),
        version: METADATA_VERSION,
        region: 'us-east-1',
        timestamp: 1_700_000_000_000,
        signature: 'b'.repeat(130),
        providers: [{
          provider: 'openai',
          services: ['example-image'],
          defaultPricing: PRICING,
          servicePricing: {
            'example-image': { inputUsdPerMillion: 10.00250000025, outputUsdPerMillion: 0 },
          },
          serviceApiProtocols: { 'example-image': ['openai-images'] },
          serviceUnitBillingModels: {
            'example-image': {
              'openai-images': {
                version: 1,
                components: [{ unit: 'output_images', priceUsd: 0.0400005, match: { size: '1024x1024' } }],
              },
            },
          },
          maxConcurrency: 4,
          currentLoad: 0,
        }],
      };
      const decodedMetadata = decodeMetadata(encodeMetadata(originalMetadata));
      const sellerTokenPricing = originalMetadata.providers[0]!.servicePricing!['example-image']!;
      const sellerUnitModel = originalMetadata.providers[0]!.serviceUnitBillingModels!['example-image']!['openai-images']!;
      const buyerTokenPricing = decodedMetadata.providers[0]!.servicePricing!['example-image']!;
      const buyerUnitModel = decodedMetadata.providers[0]!.serviceUnitBillingModels!['example-image']!['openai-images']!;

      const context = {
        sellerPeerId,
        provider: 'openai',
        service: 'example-image',
        serviceApiProtocol: 'openai-images' as const,
        attributes: { model: 'example-image', size: '1024x1024' },
      };
      const sellerTokenCost = computeCostUsdc(200, 0, sellerTokenPricing, 0);
      const sellerUnitCost = evaluateUnitBilling(sellerUnitModel, context, { units: { output_images: 1 } });
      const buyerTokenCost = computeCostUsdc(200, 0, buyerTokenPricing, 0);
      const buyerUnitCost = evaluateUnitBilling(buyerUnitModel, context, { units: { output_images: 1 } });
      expect(sellerTokenCost).toBe(2_001n);
      expect(buyerTokenCost).toBe(2_000n);
      expect(sellerUnitCost).toBe(40_001n);
      expect(buyerUnitCost).toBe(40_000n);

      const sellerTotalCost = sellerTokenCost + sellerUnitCost;
      expect(sellerTotalCost).toBe(42_002n);

      const negotiator = new BuyerPaymentNegotiator(
        identity, manager, null, null, store, {}, { emit: vi.fn() },
      );
      const imageResponseBody = new TextEncoder().encode(JSON.stringify({
        data: [{ b64_json: 'AA==' }],
        usage: { input_tokens: 200, output_tokens: 0 },
      }));

      // Honest hybrid claim (42,002 = 2,001 + 40,001 vs buyer's 42,000 = 2,000 + 40,000).
      manager.trackRequestBilling('hybrid-honest', {
        context,
        requestFacts: { kind: 'image', image: {} },
        tokenPricing: buyerTokenPricing,
        unitModel: buyerUnitModel,
      });
      manager.beginPaidRequest(sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'hybrid-honest', statusCode: 200, headers: { 'content-type': 'application/json' }, body: imageResponseBody },
        'example-image',
        'hybrid-honest',
      );
      manager.endPaidRequest(sellerPeerId, 'hybrid-honest', true);

      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'hybrid-honest',
        requiredCumulativeAmount: sellerTotalCost.toString(),
        currentAcceptedCumulative: '0',
        deposit: RESERVE.toString(),
        lastRequestCost: sellerTotalCost.toString(),
        inputTokens: '200',
        freshInputTokens: '200',
        cachedInputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: '1' } },
      }, mux);
      expect(sent).toHaveLength(1);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(42_002n);
      expect(signed()).toBe(42_002n);
      expect(warn).not.toHaveBeenCalled();

      // One base unit above both components' rounding allowance (42,003) is refused.
      sent.length = 0;
      manager.trackRequestBilling('hybrid-over', {
        context,
        requestFacts: { kind: 'image', image: {} },
        tokenPricing: buyerTokenPricing,
        unitModel: buyerUnitModel,
      });
      manager.beginPaidRequest(sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'hybrid-over', statusCode: 200, headers: { 'content-type': 'application/json' }, body: imageResponseBody },
        'example-image',
        'hybrid-over',
      );
      manager.endPaidRequest(sellerPeerId, 'hybrid-over', true);

      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'hybrid-over',
        requiredCumulativeAmount: (signed() + 42_003n).toString(),
        currentAcceptedCumulative: signed().toString(),
        deposit: RESERVE.toString(),
        lastRequestCost: '42003',
        inputTokens: '200',
        freshInputTokens: '200',
        cachedInputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: '1' } },
      }, mux);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(42_002n);

      // Pure unit charge (0 tokens) still gets only one base unit of rounding: 40,002 is refused.
      const pureImageResponseBody = new TextEncoder().encode(JSON.stringify({
        data: [{ b64_json: 'AA==' }],
      }));
      manager.trackRequestBilling('unit-only-over', {
        context,
        requestFacts: { kind: 'image', image: {} },
        tokenPricing: buyerTokenPricing,
        unitModel: buyerUnitModel,
      });
      manager.beginPaidRequest(sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'unit-only-over', statusCode: 200, headers: { 'content-type': 'application/json' }, body: pureImageResponseBody },
        'example-image',
        'unit-only-over',
      );
      manager.endPaidRequest(sellerPeerId, 'unit-only-over', true);

      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'unit-only-over',
        requiredCumulativeAmount: (signed() + 40_002n).toString(),
        currentAcceptedCumulative: signed().toString(),
        deposit: RESERVE.toString(),
        lastRequestCost: '40002',
        inputTokens: '0',
        freshInputTokens: '0',
        cachedInputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: '1' } },
      }, mux);
      expect(sent).toHaveLength(0);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(42_002n);

      // A seller cannot fabricate a token+unit split to gain a second rounding unit of verified cost
      // on a pure-unit response: verified cost is capped at 80,001 while the 1 excess unit draws from the overdraft window.
      const twoImagesBody = new TextEncoder().encode(JSON.stringify({
        data: [{ b64_json: 'AA==' }, { b64_json: 'AA==' }],
      }));
      manager.trackRequestBilling('two-images-fake-split', {
        context,
        requestFacts: { kind: 'image', image: {} },
        tokenPricing: PRICING,
        unitModel: IMAGE_MODEL,
      });
      manager.beginPaidRequest(sellerPeerId);
      negotiator.estimateCostFromResponse(
        { peerId: toPeerId(sellerPeerId) },
        { requestId: 'two-images-fake-split', statusCode: 200, headers: { 'content-type': 'application/json' }, body: twoImagesBody },
        'example-image',
        'two-images-fake-split',
      );
      manager.endPaidRequest(sellerPeerId, 'two-images-fake-split', true);

      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId: 'two-images-fake-split',
        requiredCumulativeAmount: (signed() + 80_002n).toString(),
        currentAcceptedCumulative: signed().toString(),
        deposit: RESERVE.toString(),
        lastRequestCost: '80002',
        inputTokens: '40000',
        freshInputTokens: '40000',
        cachedInputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { output_images: '1' } },
      }, mux);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(42_002n + 80_001n);
      expect(signed()).toBe(42_002n + 80_002n);
    });
  });
});
