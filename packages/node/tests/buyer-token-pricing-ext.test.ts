import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { estimateMaxTokenCostUsdc, estimateTokensFromBytesSampled } from '../src/index.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import type { NeedAuthPayload, SpendingAuthPayload } from '@antseed/protocol/messages';
import type { TokenPricingUsdPerMillion } from '@antseed/protocol/peer-metadata';

/** maxPerRequestUsdc: the most the buyer signs beyond cost it has verified ($0.50). */
const WINDOW = 500_000n;
/** maxReserveAmountUsdc: one reserve step ($1.00). */
const RESERVE = 1_000_000n;
const DEPOSIT = 10_000_000n;

/** $1 per million tokens at the base level, $2 above 100k input tokens: N tokens price to N or 2N base units. */
const TIERED: TokenPricingUsdPerMillion = {
  inputUsdPerMillion: 1,
  outputUsdPerMillion: 1,
  contextTiers: [{ aboveInputTokens: 100_000, inputUsdPerMillion: 2, outputUsdPerMillion: 2 }],
};
/** Cache writes at $3 per million, fresh input at $1. */
const WRITE_PRICED: TokenPricingUsdPerMillion = { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cacheWriteUsdPerMillion: 3 };
const FLAT: TokenPricingUsdPerMillion = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };

/**
 * How a buyer judges a seller's claim for a request priced with cache-write
 * prices or long-context tiers: the NeedAuth paths and the buyer's own signing.
 */
describe('BuyerPaymentManager: cache-write and long-context token pricing', () => {
  let tempDir: string;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let sent: SpendingAuthPayload[];
  let mux: PaymentMux;
  let sellerPeerId: string;
  let channelId: string;
  let chain: { available: bigint; locked: bigint };

  const peerId = (name: string): string => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'buyer-token-pricing-ext-'));
    store = new ChannelStore(tempDir);
    const privateKey = randomBytes(32);
    const wallet = new Wallet('0x' + bytesToHex(privateKey));
    const identity: Identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey, wallet };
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
    }, store);
    sent = [];
    mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;
    chain = { available: DEPOSIT, locked: 0n };
    vi.spyOn(manager, 'getBalance').mockImplementation(async () => ({ available: chain.available, reserved: chain.locked }));
    manager.setChannelDepositReader(async () => chain.locked);
    sellerPeerId = peerId('seller-token-pricing');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Opens a session channel whose session pricing is `pricing`. */
  async function openChannel(pricing: TokenPricingUsdPerMillion): Promise<void> {
    channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, RESERVE, pricing);
    chain = { available: chain.available - RESERVE, locked: RESERVE };
    await manager.handleAuthAck(sellerPeerId, { channelId });
    sent.length = 0;
  }

  /** The buyer received the response to `requestId` and priced it at `cost` itself. */
  const deliver = (requestId: string, cost: bigint): void => {
    manager.beginPaidRequest(sellerPeerId);
    manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: cost });
    manager.endPaidRequest(sellerPeerId, requestId);
  };

  /** The seller's post-response NeedAuth for `requestId`, claiming `cost`. */
  const sellerClaims = (requestId: string, cost: bigint, tokens: Partial<NeedAuthPayload>) => manager.handleNeedAuth(sellerPeerId, {
    channelId,
    requestId,
    requiredCumulativeAmount: cost.toString(),
    currentAcceptedCumulative: '0',
    deposit: chain.locked.toString(),
    lastRequestCost: cost.toString(),
    outputTokens: '0',
    cachedInputTokens: '0',
    ...tokens,
  }, mux);

  const signed = (): bigint => manager.getCumulativeAmount(sellerPeerId);

  it('accepts a claim priced at a context tier the request crossed', async () => {
    await openChannel(TIERED);
    // 150k input tokens: above the 100k threshold, so every token is priced at $2.
    deliver('long-prompt', 300_000n);
    await sellerClaims('long-prompt', 300_000n, { inputTokens: '150000', freshInputTokens: '150000' });
    expect(manager.getVerifiedCost(sellerPeerId), 'a tier-priced claim was judged at the base level').toBe(300_000n);
    expect(signed()).toBe(300_000n);
  });

  it('bounds a cut-off small prompt at the base level, so a NeedAuth claiming a distant tier counts no more', async () => {
    // $0.10 per million at the base level, $0.50 above 1,000,000 input tokens.
    const FAR_TIER: TokenPricingUsdPerMillion = {
      inputUsdPerMillion: 0.1,
      outputUsdPerMillion: 0.1,
      contextTiers: [{ aboveInputTokens: 1_000_000, inputUsdPerMillion: 0.5, outputUsdPerMillion: 0.5 }],
    };
    await openChannel(FAR_TIER);
    const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
    Object.assign(negotiator as object, { _bpm: manager });
    const requestBody = new TextEncoder().encode(JSON.stringify({ model: 'example-model', max_tokens: 1_000, messages: [{ role: 'user', content: 'hello '.repeat(200) }] }));
    const promptTokens = estimateTokensFromBytesSampled(requestBody);
    const baseBound = estimateMaxTokenCostUsdc(promptTokens, 1_000, { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.1 })!;
    const tierBound = estimateMaxTokenCostUsdc(promptTokens, 1_000, FAR_TIER)!;
    expect(tierBound).toBeGreaterThan(baseBound * 2n);

    // The caller aborts the attempt after it was sent.
    manager.beginPaidRequest(sellerPeerId);
    negotiator.estimateCostFromPartialResponse(
      { peerId: sellerPeerId } as never,
      { requestId: 'cut-small', body: requestBody },
      { requestId: 'cut-small', statusCode: 200, headers: {}, body: new Uint8Array(0) },
      'example-model',
    );
    manager.endPaidRequest(sellerPeerId, 'cut-small');

    // The seller claims the prompt crossed the 1M tier: 1,000,001 input tokens
    // and 1,000 output at $0.50, priced exactly at those counts.
    const claim = (1_000_001n + 1_000n) * 500_000n / 1_000_000n;
    await sellerClaims('cut-small', claim, { inputTokens: '1000001', freshInputTokens: '1000001', outputTokens: '1000' });
    const verified = manager.getVerifiedCost(sellerPeerId);
    expect(verified, 'the cut-off attempt was bounded by a tier the prompt cannot reach').toBeLessThanOrEqual(BigInt(Math.ceil(Number(baseBound) * 1.5)));
    expect(verified).toBeLessThan(tierBound);
  });

  it('judges a claim at exactly the threshold at the base level', async () => {
    await openChannel(TIERED);
    // 100k input tokens is not above 100k: the base level, $1. A claim at the tier price is too much.
    deliver('at-threshold', 100_000n);
    await sellerClaims('at-threshold', 200_000n, { inputTokens: '100000', freshInputTokens: '100000' });
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    expect(sent).toHaveLength(0);
  });

  it('prices the cache writes a seller reports at the cache-write price', async () => {
    await openChannel(WRITE_PRICED);
    // 100k input tokens, all written to the cache: 100k × $3.
    deliver('cache-write', 300_000n);
    await sellerClaims('cache-write', 300_000n, { inputTokens: '100000', freshInputTokens: '100000', cacheWriteInputTokens: '100000' });
    expect(manager.getVerifiedCost(sellerPeerId), 'cache writes were priced at the input price').toBe(300_000n);
  });

  it('refuses a claim whose cache writes exceed its fresh input', async () => {
    await openChannel(WRITE_PRICED);
    // The cost fits 100 fresh tokens at $1, so only the impossible split can refuse it.
    deliver('too-many-writes', 100n);
    await sellerClaims('too-many-writes', 100n, { inputTokens: '100', freshInputTokens: '100', cacheWriteInputTokens: '200' });
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    expect(sent).toHaveLength(0);
  });

  it('refuses a cache-write count that is not a token count, without throwing', async () => {
    await openChannel(WRITE_PRICED);
    deliver('bad-writes', 100n);
    await expect(sellerClaims('bad-writes', 100n, { inputTokens: '100', freshInputTokens: '100', cacheWriteInputTokens: '1e3' })).resolves.toBeUndefined();
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
  });

  it('accepts a NeedAuth from a seller that sends no cache-write count', async () => {
    await openChannel(FLAT);
    deliver('old-seller', 1_000n);
    await sellerClaims('old-seller', 1_000n, { inputTokens: '1000', freshInputTokens: '1000' });
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_000n);
    // Without freshInputTokens either: fresh is input minus cache reads.
    deliver('older-seller', 900n);
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'older-seller', requiredCumulativeAmount: '1900', currentAcceptedCumulative: '0', deposit: chain.locked.toString(),
      lastRequestCost: '900', inputTokens: '1000', cachedInputTokens: '0', outputTokens: '0',
    }, mux);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_900n);
  });

  it('accepts a claim one base unit off the buyer\'s exact cost', async () => {
    // 7 tokens at $0.30 per million is 2.1 base units: 2 for the buyer, a seller rounding up claims 3.
    await openChannel({ inputUsdPerMillion: 0.3, outputUsdPerMillion: 0.3 });
    deliver('rounding', 2n);
    await sellerClaims('rounding', 3n, { inputTokens: '7', freshInputTokens: '7' });
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(3n);
  });

  it('refuses, and never throws on, a claim against session pricing that cannot be priced exactly', async () => {
    // A positive price below half a µUSD per million: priced as free before, so any claim passed.
    await openChannel({ inputUsdPerMillion: 4e-7, outputUsdPerMillion: 1 });
    deliver('tiny-price', 1_000n);
    await expect(sellerClaims('tiny-price', 1_000n, { inputTokens: '1000', freshInputTokens: '1000' })).resolves.toBeUndefined();
    expect(manager.getVerifiedCost(sellerPeerId), 'a claim against unpriceable pricing was verified').toBe(0n);
    expect(sent).toHaveLength(0);
  });

  it('refuses, and never throws on, a claim against a price that is not a number', async () => {
    await openChannel({ inputUsdPerMillion: Number.NaN, outputUsdPerMillion: 1 });
    deliver('nan-price', 1_000n);
    await expect(sellerClaims('nan-price', 1_000n, { inputTokens: '1000', freshInputTokens: '1000' })).resolves.toBeUndefined();
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
  });

  it('refuses a hybrid (billingUsage) claim whose token pricing cannot be priced exactly', async () => {
    await openChannel(FLAT);
    manager.trackRequestBilling('image-tiny-price', {
      context: {
        sellerPeerId,
        provider: 'example',
        service: 'example-image',
        serviceApiProtocol: 'openai-images',
        attributes: { model: 'example-image', size: '1024x1024' },
      },
      requestFacts: { kind: 'image', image: {} },
      tokenPricing: { inputUsdPerMillion: 4e-7, outputUsdPerMillion: 1 },
      unitModel: { version: 1, components: [{ unit: 'output_images', priceUsd: 0.004, match: { size: '1024x1024' } }] },
    });
    manager.recordObservedUnitUsage('image-tiny-price', { units: { output_images: 2 } });
    deliver('image-tiny-price', 9_000n);
    await expect(manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'image-tiny-price',
      requiredCumulativeAmount: '9000',
      currentAcceptedCumulative: '0',
      deposit: chain.locked.toString(),
      lastRequestCost: '9000',
      inputTokens: '1000',
      freshInputTokens: '1000',
      cachedInputTokens: '0',
      outputTokens: '1000',
      billingUsage: { version: 1, units: { output_images: '2' } },
    }, mux)).resolves.toBeUndefined();
    expect(manager.getVerifiedCost(sellerPeerId), 'the token part was priced as free').toBe(0n);
    expect(sent).toHaveLength(0);
  });

  it('prices the cache writes the buyer saw when it signs for a response itself', async () => {
    await openChannel(WRITE_PRICED);
    // No request ID: the response is paid as reported, capped at the buyer's own cost × 1.4.
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: new Uint8Array(0),
      outputBytes: new Uint8Array(0),
      sellerClaimedCost: 300_000n,
      reportedInputTokens: 100_000n,
      reportedOutputTokens: 0n,
      reportedCachedInputTokens: 0n,
      reportedCacheWriteInputTokens: 100_000n,
    });
    expect(BigInt(payload.cumulativeAmount), 'cache writes were priced at the input price and the claim capped').toBe(300_000n);
  });

  it('reads the request\'s own pricing before the session pricing when it signs for a reported response', async () => {
    await openChannel(FLAT);
    manager.trackRequestBilling('own-pricing', {
      context: { sellerPeerId, provider: 'example', service: 'example-model', serviceApiProtocol: 'openai-chat-completions', attributes: {} },
      tokenPricing: TIERED,
    });
    manager.recordDeliveredResponse(sellerPeerId, 'own-pricing', { costUsdc: 300_000n });
    const sessionPricing = vi.spyOn(manager, 'getSessionPricing');
    await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: new Uint8Array(0),
      outputBytes: new Uint8Array(0),
      sellerClaimedCost: 300_000n,
      reportedInputTokens: 150_000n,
      reportedOutputTokens: 0n,
      service: 'example-model',
      requestId: 'own-pricing',
    });
    expect(sessionPricing, 'the reported path read the session pricing ahead of the request\'s own').not.toHaveBeenCalled();
  });
});
