import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { id, keccak256, Wallet } from 'ethers';
import { BuyerPaymentManager, type BuyerPaymentConfig, type BuyerSpendEvent } from '../src/payments/buyer-payment-manager.js';
import { ChannelStore, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from '../src/payments/channel-store.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import { estimateCostFromBytes } from '../src/payments/pricing.js';
import { decodeSpendingAuth, encodeSpendingAuth } from '@antseed/protocol/payment-codec';
import { decodeSpendingAuthMetadata, getServiceMetadataId, MAX_METADATA_SERVICES, OUTPUT_IMAGE_TOKEN_EQUIVALENT } from '@antseed/protocol/signatures';
import { decodeWorkerTail } from '@antseed/protocol/worker-attribution';
import type { SpendingAuthPayload } from '@antseed/protocol/messages';
import { captureUnitBillingContext } from '@antseed/buyer-core';
import { parseResponseUsage } from '@antseed/buyer-core/response-usage';
import { computeUsageCostUsdc } from '../src/payments/pricing.js';
import { answerCostUsdc, generateWorkerEncryptionKey, openRequest, sealRequest, usageCounts } from '../src/colony-pool/e2e.js';
import { decodeMetadata, encodeMetadata, getMetadataCodec } from '../src/discovery/metadata-codec.js';
import { mergeProviderAnnouncements, METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';

const enc = new TextEncoder();

function createTestIdentity(): Identity {
  const privateKey = randomBytes(32);
  const wallet = new Wallet('0x' + bytesToHex(privateKey));
  const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
  return { peerId, privateKey, wallet };
}

/** Generate a fake but valid-format peerId (40 hex chars) from a label. */
function fakePeerId(label: string): string {
  const hex = Buffer.from(label).toString('hex').padEnd(40, '0').slice(0, 40);
  return hex;
}

function decodeMetadataTokens(metadata: string): {
  inputTokens: bigint;
  outputTokens: bigint;
  outputImages: bigint;
  videoGenerations: bigint;
  videoSeconds: bigint;
  inputCharacters: bigint;
} {
  const decoded = decodeSpendingAuthMetadata(metadata);
  return {
    inputTokens: decoded.cumulativeInputTokens,
    outputTokens: decoded.cumulativeOutputTokens,
    outputImages: decoded.cumulativeOutputImages,
    videoGenerations: decoded.cumulativeVideoGenerations,
    videoSeconds: decoded.cumulativeVideoSeconds,
    inputCharacters: decoded.cumulativeInputCharacters,
  };
}

function decodeMetadataServices(metadata: string): Array<{
  serviceId: string;
  cumulativeAmount: bigint;
  cumulativeInputTokens: bigint;
  cumulativeCachedInputTokens: bigint;
  cumulativeOutputTokens: bigint;
  cumulativeRequestCount: bigint;
  cumulativeOutputImages: bigint;
}> {
  return decodeSpendingAuthMetadata(metadata).services.map((service) => ({
    serviceId: service.serviceId,
    cumulativeAmount: service.cumulativeAmount,
    cumulativeInputTokens: service.cumulativeInputTokens,
    cumulativeCachedInputTokens: service.cumulativeCachedInputTokens,
    cumulativeOutputTokens: service.cumulativeOutputTokens,
    cumulativeRequestCount: service.cumulativeRequestCount,
    cumulativeOutputImages: service.cumulativeOutputImages,
  }));
}

function createMockPaymentMux(): PaymentMux & {
  sentSpendingAuths: unknown[];
} {
  const mux = {
    sentSpendingAuths: [] as unknown[],
    sendSpendingAuth(payload: unknown) { mux.sentSpendingAuths.push(payload); },
    sendAuthAck() {},
    sendPaymentRequired() {},
    sendNeedAuth() {},
    onSpendingAuth() {},
    onAuthAck() {},
    onPaymentRequired() {},
    onNeedAuth() {},
    handleFrame: vi.fn(),
  };
  return mux as unknown as PaymentMux & { sentSpendingAuths: unknown[] };
}

function makeConfig(dataDir: string, overrides?: Partial<BuyerPaymentConfig>): BuyerPaymentConfig {
  return {
    rpcUrl: 'http://127.0.0.1:8545',
    depositsContractAddress: '0x' + 'dd'.repeat(20),
    channelsContractAddress: '0x' + 'cc'.repeat(20),
    usdcAddress: '0x' + 'ee'.repeat(20),
    identityRegistryAddress: '0x' + 'ff'.repeat(20),
    chainId: 31337,
    defaultAuthDurationSecs: 3600,
    maxPerRequestUsdc: 100_000n, // $0.10
    maxReserveAmountUsdc: 10_000_000n, // $10.00
    dataDir,
    ...overrides,
  };
}

/** Standard test pricing: $3/M input, $15/M output (similar to GPT-4). */
const TEST_PRICING = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
/** A price at which the small charges some tests claim cover their token counts. */
const CHEAP_PRICING = { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.1 };

/** Realistic test content to get stable tokenx estimates. */
const SAMPLE_INPUT = enc.encode(
  'What is the capital of France? Please provide a detailed answer with historical context.',
);
const SAMPLE_OUTPUT = enc.encode(
  'The capital of France is Paris. Paris has been the capital since the late 10th century when Hugh Capet made it the seat of the French kingdom. The city is located on the Seine River in northern France and is the most populous city in France with over 2 million inhabitants in the city proper.',
);

/** Pre-compute tokenx cost estimate for SAMPLE_INPUT/OUTPUT. */
const SAMPLE_ESTIMATE = estimateCostFromBytes(SAMPLE_INPUT, SAMPLE_OUTPUT, TEST_PRICING);

describe('BuyerPaymentManager', () => {
  let tempDir: string;
  let identity: Identity;
  let manager: BuyerPaymentManager;
  let store: ChannelStore;
  let mux: ReturnType<typeof createMockPaymentMux>;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'buyer-pm-test-'));
    identity = createTestIdentity();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
    const wallet = Wallet.createRandom();
    manager.setSigner(wallet);
    mux = createMockPaymentMux();
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  // ── authorizeSpending ──────────────────────────────────────────

  it('authorizeSpending sends SpendingAuth with channelId and reserve fields', async () => {
    const sellerPeerId = fakePeerId('seller-peer-001');
    const minBudget = 50_000n;

    const channelId = await manager.authorizeSpending(sellerPeerId, mux, minBudget, TEST_PRICING);

    expect(channelId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(mux.sentSpendingAuths.length).toBe(1);

    const sent = mux.sentSpendingAuths[0] as Record<string, unknown>;
    expect(sent.cumulativeAmount).toBe('0');
    expect(sent.metadataHash).toBeTypeOf('string');
    expect(sent.channelId).toBe(channelId);
    expect(sent.spendingAuthSig).toBeTypeOf('string');
    expect(sent.reserveSalt).toBeTypeOf('string');
    expect(sent.reserveMaxAmount).toBe('10000000');
  });

  it('authorizeSpending sends ABI-encoded zero metadata (not empty string)', async () => {
    const sellerPeerId = fakePeerId('seller-peer-meta');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);

    expect(channelId).toMatch(/^0x[0-9a-f]{64}$/);
    const sent = mux.sentSpendingAuths[0] as Record<string, unknown>;
    // metadata must be a valid hex-encoded bytes value, not ''
    expect(sent.metadata).toBeTypeOf('string');
    expect(sent.metadata).not.toBe('');
    expect((sent.metadata as string).startsWith('0x')).toBe(true);
    // v5 zero metadata: eight head words (version, input, output, requests,
    // images, video generations, video seconds, speech characters) + empty services array
    // (offset + length) = 10 words.
    expect((sent.metadata as string).length).toBe(2 + 10 * 64);
  });

  it('does not transmit ReserveAuth when durable persistence fails', async () => {
    const persistenceError = new Error('durable write failed');
    Object.assign(store, {
      commitAuthorization: vi.fn().mockRejectedValue(persistenceError),
    });

    await expect(
      manager.authorizeSpending(fakePeerId('seller-persist-fail'), mux, 50_000n, TEST_PRICING),
    ).rejects.toThrow('durable write failed');
    expect(mux.sentSpendingAuths).toHaveLength(0);
  });

  it('authorizeSpending rejects if minBudgetPerRequest exceeds maxPerRequestUsdc', async () => {
    const sellerPeerId = fakePeerId('seller-peer-reject');
    const tooLarge = 200_000n;

    const channelId = await manager.authorizeSpending(sellerPeerId, mux, tooLarge, TEST_PRICING);

    expect(channelId).toBe('');
    expect(mux.sentSpendingAuths.length).toBe(0);
  });

  it('authorizeSpending initializes verifiedCost to 0', async () => {
    const sellerPeerId = fakePeerId('seller-init');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
  });

  // ── AuthAck ────────────────────────────────────────────────────

  it('handleAuthAck marks session as confirmed', async () => {
    const sellerPeerId = fakePeerId('seller-peer-003');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    expect(manager.isAuthorized(sellerPeerId)).toBe(false);

    manager.handleAuthAck(sellerPeerId, { channelId });
    expect(manager.isAuthorized(sellerPeerId)).toBe(true);
  });

  it('isAuthorized returns true for confirmed session, false otherwise', async () => {
    const peerId1 = fakePeerId('seller-peer-auth-1');
    const peerId2 = fakePeerId('seller-peer-auth-2');

    expect(manager.isAuthorized(peerId1)).toBe(false);

    const cid = await manager.authorizeSpending(peerId1, mux, 10_000n, TEST_PRICING);
    expect(manager.isAuthorized(peerId1)).toBe(false);

    manager.handleAuthAck(peerId1, { channelId: cid });
    expect(manager.isAuthorized(peerId1)).toBe(true);
    expect(manager.isAuthorized(peerId2)).toBe(false);
  });

  // ── recordResponseBytes ────────────────────────────────────────

  it('recordResponseBytes accumulates verified cost using tokenx', async () => {
    const sellerPeerId = fakePeerId('seller-bytes');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    const result1 = manager.recordResponseBytes(sellerPeerId, SAMPLE_INPUT, SAMPLE_OUTPUT);
    expect(result1).not.toBeNull();
    expect(result1!.inputTokens).toBeGreaterThan(5);
    expect(result1!.outputTokens).toBeGreaterThan(20);
    expect(result1!.verifiedCost).toBeGreaterThan(0n);
    expect(result1!.verifiedCost).toBe(SAMPLE_ESTIMATE.cost);

    // Second response accumulates
    const result2 = manager.recordResponseBytes(sellerPeerId, SAMPLE_INPUT, SAMPLE_OUTPUT);
    expect(result2!.verifiedCost).toBe(SAMPLE_ESTIMATE.cost * 2n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(SAMPLE_ESTIMATE.cost * 2n);
  });

  it('recordResponseBytes returns null without pricing', async () => {
    const sellerPeerId = fakePeerId('seller-no-pricing');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n); // no pricing
    const result = manager.recordResponseBytes(sellerPeerId, SAMPLE_INPUT, SAMPLE_OUTPUT);
    expect(result).toBeNull();
  });

  // ── signPerRequestAuth (overdraft model) ───────────────────────

  it('signPerRequestAuth uses seller claimed cost within tolerance', async () => {
    const sellerPeerId = fakePeerId('seller-perreq');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, {
      channelId: (mux.sentSpendingAuths[0] as Record<string, unknown>).channelId as string,
    });

    // Seller claims less than buyer estimate * 1.4 → accepted as-is
    const sellerClaim = SAMPLE_ESTIMATE.cost / 2n; // well under tolerance
    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: sellerClaim },
    );

    // new cumulative = 0 (initial) + sellerClaim
    expect(BigInt(payload.cumulativeAmount)).toBe(sellerClaim);
    expect(payload.spendingAuthSig).toBeTypeOf('string');
  });

  it('leaves post-response state unchanged when authorization persistence fails', async () => {
    const sellerPeerId = fakePeerId('seller-post-response-persist-fail');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    const originalCommit = store.commitAuthorization.bind(store);
    Object.assign(store, {
      commitAuthorization: vi.fn()
        .mockRejectedValueOnce(new Error('durable post-response write failed'))
        .mockImplementation(originalCommit),
    });
    const spendEvents: unknown[] = [];
    manager.setSpendListener((event) => spendEvents.push(event));

    const response = {
      inputBytes: SAMPLE_INPUT,
      outputBytes: SAMPLE_OUTPUT,
      sellerClaimedCost: SAMPLE_ESTIMATE.cost,
      reportedInputTokens: 20n,
      reportedOutputTokens: 10n,
      service: 'gpt-test',
      requestId: 'post-response-persist-fail',
    };
    manager.recordDeliveredResponse(sellerPeerId, response.requestId, { costUsdc: SAMPLE_ESTIMATE.cost });
    await expect(manager.signPerRequestAuth(sellerPeerId, response))
      .rejects.toThrow('durable post-response write failed');

    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(0n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    expect(spendEvents).toHaveLength(0);

    await manager.signPerRequestAuth(sellerPeerId, response);
    const metadata = decodeSpendingAuthMetadata(store.getChannel(channelId)!.latestMetadata!);
    expect(metadata.cumulativeRequestCount).toBe(1n);
    expect(metadata.cumulativeInputTokens).toBe(20n);
    expect(metadata.cumulativeOutputTokens).toBe(10n);
    expect(spendEvents).toHaveLength(1);
  });

  it('signPerRequestAuth caps seller claim at tolerance multiplier', async () => {
    const sellerPeerId = fakePeerId('seller-cap');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    // Seller claims way more than buyer estimate * 1.4
    const outrageousClaim = SAMPLE_ESTIMATE.cost * 10n;
    const maxAcceptable = BigInt(Math.ceil(Number(SAMPLE_ESTIMATE.cost) * 1.4));

    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: outrageousClaim },
    );

    // new cumulative = 0 (initial) + capped amount
    expect(BigInt(payload.cumulativeAmount)).toBe(maxAcceptable);
  });

  it('signPerRequestAuth caps at overdraft limit (verifiedCost + maxPerRequestUsdc)', async () => {
    const sellerPeerId = fakePeerId('seller-overdraft');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    // Seller claims a huge cost — tolerance caps it first, then overdraft limit
    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 500_000n },
    );

    // maxSignable = verifiedCost + maxPerRequestUsdc(100_000)
    const maxSignable = SAMPLE_ESTIMATE.cost + 100_000n;
    // The tolerance cap (1.4x estimate) is applied first, which is smaller than overdraft
    expect(BigInt(payload.cumulativeAmount)).toBeLessThanOrEqual(maxSignable);
  });

  it('signPerRequestAuth advances after multiple responses', async () => {
    const sellerPeerId = fakePeerId('seller-multi');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    // Use a claim within tolerance so it's accepted as-is
    const claim = SAMPLE_ESTIMATE.cost / 2n; // well under 1.4x estimate

    const { payload: p1 } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: claim },
    );
    expect(BigInt(p1.cumulativeAmount)).toBe(claim);

    const { payload: p2 } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: claim },
    );
    expect(BigInt(p2.cumulativeAmount)).toBe(claim * 2n);
  });

  it('signPerRequestAuth uses buyer estimate when no seller claim', async () => {
    const sellerPeerId = fakePeerId('seller-no-claim');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT },
    );

    // Buyer estimate used as cost, cumulative = 0 + estimate
    expect(BigInt(payload.cumulativeAmount)).toBe(SAMPLE_ESTIMATE.cost);
  });

  it('signPerRequestAuth ensures monotonic increase', async () => {
    const sellerPeerId = fakePeerId('seller-mono');
    await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);

    // Tiny response — cost would be very small, but cumulative must advance
    const tiny = enc.encode('Hi');
    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: tiny, outputBytes: tiny, sellerClaimedCost: 1n },
    );

    expect(BigInt(payload.cumulativeAmount)).toBe(1n);
  });

  it('signPerRequestAuth uses seller claimed cost for verifiedCost when no pricing available', async () => {
    // Simulate post-restart state: session exists but no pricing in memory
    const sellerPeerId = fakePeerId('seller-no-pricing-restart');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n); // no pricing!

    const sellerClaim = 5_000n;
    const { payload: p1 } = await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: sellerClaim,
        reportedInputTokens: 100n,
        reportedOutputTokens: 50n,
      },
    );

    // Cumulative should advance by seller's claimed cost
    expect(BigInt(p1.cumulativeAmount)).toBe(sellerClaim);

    // Second request — verifiedCost should have grown, allowing maxSignable to increase
    const { payload: p2 } = await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: sellerClaim,
        reportedInputTokens: 100n,
        reportedOutputTokens: 50n,
      },
    );

    // Should advance further — not stuck at the same value
    expect(BigInt(p2.cumulativeAmount)).toBe(sellerClaim * 2n);
  });

  it('signPerRequestAuth signals topUpNeeded at the initial headroom threshold', async () => {
    const sellerPeerId = fakePeerId('seller-topup');
    // Use a ceiling just above the expected cost, leaving much less than the
    // initial reserve's 35% headroom threshold after one request.
    const initialBudget = 9_000n;
    const ceiling = SAMPLE_ESTIMATE.cost + 100n; // tight ceiling
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: ceiling, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());

    await manager.authorizeSpending(sellerPeerId, mux, initialBudget, TEST_PRICING);

    const { topUpNeeded, payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: SAMPLE_ESTIMATE.cost },
    );

    expect(BigInt(payload.cumulativeAmount)).toBe(SAMPLE_ESTIMATE.cost);
    expect(topUpNeeded).toBe(true);
  });

  it('signPerRequestAuth accepts seller claim above buyer estimate when within tolerance', async () => {
    const sellerPeerId = fakePeerId('seller-above-ok');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    // Seller claims 1.3x the buyer's estimate — within 1.4x tolerance
    const sellerClaim = BigInt(Math.ceil(Number(SAMPLE_ESTIMATE.cost) * 1.3));
    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: sellerClaim },
    );

    // Seller's claim accepted as-is (not reduced to buyer's estimate)
    expect(BigInt(payload.cumulativeAmount)).toBe(sellerClaim);
  });

  it('signPerRequestAuth does not underpay when seller claim is slightly above buyer estimate', async () => {
    const sellerPeerId = fakePeerId('seller-no-underpay');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    // Seller claims 10% more than buyer's estimate — well within tolerance
    const sellerClaim = SAMPLE_ESTIMATE.cost + SAMPLE_ESTIMATE.cost / 10n;
    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: sellerClaim },
    );

    // acceptedCost must be the seller's claim, not the buyer's lower estimate
    const cumulative = BigInt(payload.cumulativeAmount);
    expect(cumulative).toBe(sellerClaim);
    expect(cumulative).toBeGreaterThan(SAMPLE_ESTIMATE.cost);
  });

  it('signPerRequestAuth trusts seller claimed cost of zero (no byte fallback)', async () => {
    const sellerPeerId = fakePeerId('seller-zero-claim');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 0n },
    );

    // Seller claimed cost=0 is authoritative — no byte-based fallback, no forced +1
    expect(BigInt(payload.cumulativeAmount)).toBe(0n);
  });

  it('signPerRequestAuth prefers reported tokens over byte estimation for metadata', async () => {
    const sellerPeerId = fakePeerId('seller-reported');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    const reportedIn = 5000n;
    const reportedOut = 200n;
    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        reportedInputTokens: reportedIn,
        reportedOutputTokens: reportedOut,
      },
    );

    // Metadata should encode reported tokens, not byte-estimated tokens.
    // The metadata is ABI-encoded: (version, inputTokens, outputTokens, requestCount)
    // We can verify by checking the payload has a valid metadataHash
    expect(payload.metadata).toBeTypeOf('string');
    expect(payload.metadataHash).toBeTypeOf('string');
    // Cumulative should use cost from reported tokens, not from bytes.
    // Since cumulative starts at 0, the cumulative amount equals the reported cost.
    const reportedCost = BigInt(Math.round(
      (Number(reportedIn) * TEST_PRICING.inputUsdPerMillion +
       Number(reportedOut) * TEST_PRICING.outputUsdPerMillion) / 1_000_000 * 1_000_000
    ));
    expect(BigInt(payload.cumulativeAmount)).toBe(reportedCost);
  });

  it('signPerRequestAuth includes cached tokens in metadata input total', async () => {
    const sellerPeerId = fakePeerId('seller-cached-total');
    const pricing = { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 };
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, pricing);

    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        reportedInputTokens: 1000n,
        reportedCachedInputTokens: 800n,
        reportedOutputTokens: 100n,
      },
    );

    const meta = decodeMetadataTokens(payload.metadata);
    expect(meta.inputTokens).toBe(1000n);
    expect(meta.outputTokens).toBe(100n);
    expect(BigInt(payload.cumulativeAmount)).toBe(2340n);
  });

  it('signPerRequestAuth appends cumulative per-service metadata', async () => {
    const sellerPeerId = fakePeerId('seller-service-meta');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, CHEAP_PRICING);

    await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: 100n,
        reportedInputTokens: 1000n,
        reportedCachedInputTokens: 200n,
        reportedOutputTokens: 50n,
        service: 'gpt-5',
      },
    );

    await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: 50n,
        reportedInputTokens: 500n,
        reportedCachedInputTokens: 100n,
        reportedOutputTokens: 25n,
        service: 'gpt-5',
      },
    );

    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: 250n,
        reportedInputTokens: 2000n,
        reportedCachedInputTokens: 300n,
        reportedOutputTokens: 75n,
        service: 'claude-opus',
      },
    );

    // The legacy first-four-field decode still works with the appended services array.
    const meta = decodeMetadataTokens(payload.metadata);
    expect(meta.inputTokens).toBe(3500n);
    expect(meta.outputTokens).toBe(150n);

    const services = decodeMetadataServices(payload.metadata);
    expect(services).toHaveLength(2);
    expect(services).toContainEqual({
      serviceId: id('gpt-5'),
      cumulativeAmount: 150n,
      cumulativeInputTokens: 1500n,
      cumulativeCachedInputTokens: 300n,
      cumulativeOutputTokens: 75n,
      cumulativeRequestCount: 2n,
      cumulativeOutputImages: 0n,
    });
    expect(services).toContainEqual({
      serviceId: id('claude-opus'),
      cumulativeAmount: 250n,
      cumulativeInputTokens: 2000n,
      cumulativeCachedInputTokens: 300n,
      cumulativeOutputTokens: 75n,
      cumulativeRequestCount: 1n,
      cumulativeOutputImages: 0n,
    });

    const channel = store.getActiveChannelByPeer(sellerPeerId, CHANNEL_ROLE.BUYER);
    expect(channel).not.toBeNull();
    const storedServices = store.getServiceTotals(channel!.sessionId);
    expect(storedServices).toHaveLength(2);
    expect(storedServices).toContainEqual(expect.objectContaining({
      serviceId: id('gpt-5'),
      cumulativeAmount: '150',
      cumulativeInputTokens: '1500',
      cumulativeCachedInputTokens: '300',
      cumulativeOutputTokens: '75',
      cumulativeRequestCount: '2',
    }));
  });

  it('signPerRequestAuth suppresses per-service metadata when disabled', async () => {
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, {
      disableMetadataV2Services: true,
    }), store);
    manager.setSigner(Wallet.createRandom());

    const sellerPeerId = fakePeerId('seller-no-service-meta');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, CHEAP_PRICING);

    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: 100n,
        reportedInputTokens: 1000n,
        reportedCachedInputTokens: 200n,
        reportedOutputTokens: 50n,
        service: 'sensitive-model',
      },
    );

    const meta = decodeMetadataTokens(payload.metadata);
    expect(meta.inputTokens).toBe(1000n);
    expect(meta.outputTokens).toBe(50n);
    expect(decodeMetadataServices(payload.metadata)).toEqual([]);

    const channel = store.getActiveChannelByPeer(sellerPeerId, CHANNEL_ROLE.BUYER);
    expect(channel).not.toBeNull();
    expect(store.getServiceTotals(channel!.sessionId)).toEqual([]);
  });

  it('signPerRequestAuth hydrates cumulative service metadata after restart', async () => {
    const sellerPeerId = fakePeerId('seller-service-restart');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, CHEAP_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });

    await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: 100n,
        reportedInputTokens: 1000n,
        reportedCachedInputTokens: 200n,
        reportedOutputTokens: 50n,
        service: 'gpt-5',
      },
    );

    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
    manager.setSigner(identity.wallet);

    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: 50n,
        reportedInputTokens: 500n,
        reportedCachedInputTokens: 100n,
        reportedOutputTokens: 25n,
        service: 'gpt-5',
      },
    );

    const [service] = decodeMetadataServices(payload.metadata);
    expect(service).toEqual({
      serviceId: id('gpt-5'),
      cumulativeAmount: 150n,
      cumulativeInputTokens: 1500n,
      cumulativeCachedInputTokens: 300n,
      cumulativeOutputTokens: 75n,
      cumulativeRequestCount: 2n,
      cumulativeOutputImages: 0n,
    });
  });

  it('signPerRequestAuth throws if no active session', async () => {
    await expect(
      manager.signPerRequestAuth('nonexistent-peer', { inputBytes: new Uint8Array(0), outputBytes: new Uint8Array(0) }),
    ).rejects.toThrow(/No active session/);
  });

  it('signs per-worker totals for colony pool requests and keeps them across a restart', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const workerA = '0x1000000000000000000000000000000000000001';
    const workerB = '0x2000000000000000000000000000000000000002';
    const stats = (requestId: string, sellerClaimedCost: bigint) => ({
      inputBytes: SAMPLE_INPUT,
      outputBytes: SAMPLE_OUTPUT,
      sellerClaimedCost,
      reportedInputTokens: 100n,
      reportedOutputTokens: 10n,
      service: 'qwen',
      requestId,
    });

    const usage = { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 10n };
    // The buyer's own price for each answer, as its request path records it.
    const delivered = (requestId: string, costUsdc: bigint) => manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc });
    manager.recordWorkerAttribution(sellerPeerId, 'req-a', workerA);
    delivered('req-a', 100n);
    manager.recordWorkerDelivery(sellerPeerId, 'req-a', usage);
    await manager.signPerRequestAuth(sellerPeerId, stats('req-a', 100n));
    manager.recordWorkerAttribution(sellerPeerId, 'req-b', workerB);
    delivered('req-b', 150n);
    manager.recordWorkerDelivery(sellerPeerId, 'req-b', usage);
    await manager.signPerRequestAuth(sellerPeerId, stats('req-b', 150n));
    // A request no worker was assigned (an ordinary provider of the same seller) stays unattributed.
    manager.trackPoolSellerRequest(sellerPeerId, 'req-c');
    delivered('req-c', 450n);
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, stats('req-c', 450n));
    expect(decodeWorkerTail(payload.metadata)).toEqual([
      { worker: workerA, cumulativeAmount: 100n },
      { worker: workerB, cumulativeAmount: 150n },
    ]);
    expect(decodeMetadataTokens(payload.metadata).inputTokens).toBe(300n);

    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
    manager.setSigner(identity.wallet);
    manager.recordWorkerAttribution(sellerPeerId, 'req-d', workerA);
    manager.recordDeliveredResponse(sellerPeerId, 'req-d', { costUsdc: 25n });
    manager.recordWorkerDelivery(sellerPeerId, 'req-d', usage);
    const after = await manager.signPerRequestAuth(sellerPeerId, stats('req-d', 25n));
    expect(decodeWorkerTail(after.payload.metadata)).toEqual([
      { worker: workerA, cumulativeAmount: 125n },
      { worker: workerB, cumulativeAmount: 150n },
    ]);
  });

  it('credits a worker from headroom signed before its answer, re-signing one unit higher each time', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-headroom');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const worker = '0x1000000000000000000000000000000000000001';
    const usage = { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 10n };
    const stats = (requestId: string) => ({
      inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 100n,
      reportedInputTokens: 100n, reportedOutputTokens: 10n, service: 'qwen', requestId,
    });
    // A seller prompt signs 500 ahead, before any answer: no worker to credit yet.
    mux.sentSpendingAuths.length = 0;
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '500', currentAcceptedCumulative: '0', deposit: '1000000' }, mux);
    expect(mux.sentSpendingAuths).toHaveLength(1);
    expect(decodeWorkerTail((mux.sentSpendingAuths[0] as { metadata: string }).metadata)).toBeNull();
    // Two worker answers the headroom covers: each is credited in an auth one unit higher, so the
    // pool can settle it even after it settled the headroom (the contract pays it from what that held).
    for (const requestId of ['req-a', 'req-b']) {
      manager.recordWorkerAttribution(sellerPeerId, requestId, worker);
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: 100n });
      manager.recordWorkerDelivery(sellerPeerId, requestId, usage);
      await manager.signPerRequestAuth(sellerPeerId, stats(requestId));
    }
    const latest = manager.latestSpendingAuth(sellerPeerId)!;
    expect(latest.cumulativeAmount).toBe('502');
    expect(decodeWorkerTail(latest.metadata)).toEqual([{ worker, cumulativeAmount: 200n }]);
  });

  it('credits a worker at the same amount when headroom at the reserve ceiling covers its answer, and on close', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-ceiling');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const worker = '0x1000000000000000000000000000000000000001';
    // A reserve of 10000, and a seller prompt that signs all of it before any answer (its top-up
    // is still pending, so 10000 is all the pool can settle).
    (manager as unknown as { _currentReserveCeiling: Map<string, bigint> })._currentReserveCeiling.set(sellerPeerId, 10_000n);
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0', deposit: '10000' }, mux);
    const ceilingAuth = manager.latestSpendingAuth(sellerPeerId)!;
    expect(ceilingAuth.cumulativeAmount).toBe('10000');
    manager.recordWorkerAttribution(sellerPeerId, 'req-c', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'req-c', { costUsdc: 100n });
    manager.recordWorkerDelivery(sellerPeerId, 'req-c', { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 10n });
    await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 100n,
      reportedInputTokens: 100n, reportedOutputTokens: 10n, service: 'qwen', requestId: 'req-c',
    });
    // No auth above 10000 fits: the tail is signed at 10000, which the pool pays from what it holds
    // when the seller closes (or tops up) with it.
    const latest = manager.latestSpendingAuth(sellerPeerId)!;
    expect(latest.cumulativeAmount).toBe('10000');
    expect(decodeWorkerTail(latest.metadata)).toEqual([{ worker, cumulativeAmount: 100n }]);
    const close = await manager.buildCloseChannelRequest(sellerPeerId);
    expect(close.cumulativeAmount).toBe('10000');
    expect(decodeWorkerTail(close.metadata!)).toEqual([{ worker, cumulativeAmount: 100n }]);
  });

  describe('a refusal that could not be stored', () => {
    const refuseWithLockedStore = async () => {
      const sellerPeerId = fakePeerId('seller-refusal-locked');
      const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
      await manager.handleAuthAck(sellerPeerId, { channelId });
      const refuse = (requestId: string) => manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: 0n, refused: 'all' });
      const locked = vi.spyOn(store, 'upsertChannel').mockImplementation(() => { throw new Error('database is locked'); });
      expect(() => refuse('first')).toThrow('database is locked');
      locked.mockRestore();
      const ask = async (buyer: BuyerPaymentManager) => {
        await buyer.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '5000', currentAcceptedCumulative: '0', deposit: '10000000' }, mux);
        return buyer.getCumulativeAmount(sellerPeerId);
      };
      return { refuse, ask };
    };

    it('is stored with the next one, and holds after a restart', async () => {
      const { refuse, ask } = await refuseWithLockedStore();
      refuse('second');
      const restarted = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
      restarted.setSigner(Wallet.createRandom());
      expect(await ask(restarted)).toBe(0n);
    });

    it('holds in the meantime', async () => {
      const { ask } = await refuseWithLockedStore();
      expect(await ask(manager)).toBe(0n);
    });
  });

  it('sends worker credit signed at an amount the seller accepted before again when the channel is replaced', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-replaced');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const worker = '0x1000000000000000000000000000000000000001';
    (manager as unknown as { _currentReserveCeiling: Map<string, bigint> })._currentReserveCeiling.set(sellerPeerId, 10_000n);
    const needAuth = { channelId, requiredCumulativeAmount: '10000', deposit: '10000' };
    await manager.handleNeedAuth(sellerPeerId, { ...needAuth, currentAcceptedCumulative: '0' }, mux);
    await manager.handleNeedAuth(sellerPeerId, { ...needAuth, currentAcceptedCumulative: '10000' }, mux);
    expect(manager.getSellerAcceptedCumulative(sellerPeerId)).toBe(10_000n);
    manager.recordWorkerAttribution(sellerPeerId, 'req-c', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'req-c', { costUsdc: 100n });
    manager.recordWorkerDelivery(sellerPeerId, 'req-c', { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 10n });
    // The connection drops before the authorization with the credit is sent.
    await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 100n,
      reportedInputTokens: 100n, reportedOutputTokens: 10n, service: 'qwen', requestId: 'req-c',
    });
    const latest = manager.latestSpendingAuth(sellerPeerId)!;
    expect(latest.cumulativeAmount).toBe('10000');
    expect(decodeWorkerTail(latest.metadata)).toEqual([{ worker, cumulativeAmount: 100n }]);

    mux.sentSpendingAuths.length = 0;
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, undefined, TEST_PRICING, undefined, undefined, { channelId, signed: 10_000n });
    const sent = mux.sentSpendingAuths as Array<{ channelId: string }>;
    expect(sent.filter((payload) => payload.channelId === channelId)).toEqual([
      expect.objectContaining({ cumulativeAmount: '10000', metadata: latest.metadata }),
    ]);
  });

  it('carries worker credit still owed in the close authorization', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-close-owed');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const worker = '0x1000000000000000000000000000000000000001';
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '500', currentAcceptedCumulative: '0', deposit: '1000000' }, mux);
    // A verified answer the signed headroom covers, owed but not yet signed into any tail.
    manager.recordWorkerAttribution(sellerPeerId, 'req-owed', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'req-owed', { costUsdc: 100n });
    manager.recordWorkerDelivery(sellerPeerId, 'req-owed', { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 10n });
    const internals = manager as unknown as { _workerCreditDue: Map<string, Map<string, { worker: string; owed: bigint }>>; _verifiedCost: Map<string, bigint>; _requestLedgers: Map<string, Map<string, unknown>> };
    internals._verifiedCost.set(sellerPeerId, (internals._verifiedCost.get(sellerPeerId) ?? 0n) + 100n);
    internals._workerCreditDue.set(sellerPeerId, new Map([['req-owed', { worker: worker.toLowerCase(), owed: 100n }]]));
    internals._requestLedgers.get(sellerPeerId)?.delete('req-owed');
    const close = await manager.buildCloseChannelRequest(sellerPeerId);
    expect(decodeWorkerTail(close.metadata!)).toEqual([{ worker, cumulativeAmount: 100n }]);
    expect(internals._workerCreditDue.get(sellerPeerId)).toBeUndefined();
  });

  it('keeps a worker credit committed while a close is signed at the same amount', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-close-race');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const worker = '0x1000000000000000000000000000000000000001';
    // At the reserve ceiling: a worker's credit is signed at the same amount as the close.
    (manager as unknown as { _currentReserveCeiling: Map<string, bigint> })._currentReserveCeiling.set(sellerPeerId, 10_000n);
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0', deposit: '10000' }, mux);
    manager.recordWorkerAttribution(sellerPeerId, 'req-c', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'req-c', { costUsdc: 100n });
    manager.recordWorkerDelivery(sellerPeerId, 'req-c', { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 10n });
    // The close's signature is slow; the worker's answer is signed meanwhile.
    const wallet = Wallet.createRandom();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let delayNext = true;
    manager.setSigner(new Proxy(wallet, {
      get(target, prop) {
        if (prop === 'signTypedData') {
          return async (...args: Parameters<Wallet['signTypedData']>) => {
            if (delayNext) {
              delayNext = false;
              await gate;
            }
            return target.signTypedData(...args);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }));
    const closing = manager.buildCloseChannelRequest(sellerPeerId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const signing = manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 100n,
      reportedInputTokens: 100n, reportedOutputTokens: 10n, service: 'qwen', requestId: 'req-c',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const close = await closing;
    await signing;
    // The close signed what it saw; the worker's credit, committed after it, stays the latest proof.
    expect(decodeWorkerTail(close.metadata!)).toBeNull();
    const latest = manager.latestSpendingAuth(sellerPeerId)!;
    expect(latest.cumulativeAmount).toBe('10000');
    expect(decodeWorkerTail(latest.metadata)).toEqual([{ worker, cumulativeAmount: 100n }]);
    expect(decodeWorkerTail(store.getChannel(channelId)!.latestMetadata!)).toEqual([{ worker, cumulativeAmount: 100n }]);
  });

  it('keeps worker credit still owed across a restart, and credits exactly the rest once a top-up lets it be signed', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-credit-restart');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const worker = '0x1000000000000000000000000000000000000001';
    (manager as unknown as { _currentReserveCeiling: Map<string, bigint> })._currentReserveCeiling.set(sellerPeerId, 10_000n);
    // 9950 of the 10000 reserve is spent on an ordinary request.
    manager.recordDeliveredResponse(sellerPeerId, 'plain', { costUsdc: 9_950n });
    await manager.signPerRequestAuth(sellerPeerId, { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'plain', service: 'qwen' });
    // A 9000 worker answer the reserve caps at 10000: only 50 of it is signed and credited; 8950 stays owed.
    manager.recordWorkerAttribution(sellerPeerId, 'req-w', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'req-w', { costUsdc: 9_000n });
    manager.recordWorkerDelivery(sellerPeerId, 'req-w', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
    await manager.signPerRequestAuth(sellerPeerId, { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-w', service: 'qwen' });
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(10_000n);
    expect(decodeWorkerTail(manager.latestSpendingAuth(sellerPeerId)!.metadata)).toEqual([{ worker, cumulativeAmount: 50n }]);

    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
    manager.setSigner(identity.wallet);
    // The top-up lands, and the seller asks for everything it served.
    await manager.reconcileReserveAmount(sellerPeerId, 10_010_000n);
    mux.sentSpendingAuths.length = 0;
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '18950', currentAcceptedCumulative: '10000', deposit: '10010000' }, mux);
    const latest = manager.latestSpendingAuth(sellerPeerId)!;
    expect(latest.cumulativeAmount).toBe('18950');
    expect(decodeWorkerTail(latest.metadata)).toEqual([{ worker, cumulativeAmount: 9_000n }]);
    expect(store.getChannel(channelId)!.workerCreditDue ?? null).toBeNull();
  });

  it('credits workers from headroom already signed as well as the new increment on a 402 catch-up', async () => {
    const sellerPeerId = fakePeerId('seller-pool-extend-headroom');
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxPerRequestUsdc: 10_000n, maxReserveAmountUsdc: 100_000n }), store);
    manager.setSigner(identity.wallet);
    mux = createMockPaymentMux();
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 100_000n, TEST_PRICING);
    const channelId = (mux.sentSpendingAuths[0] as Record<string, string>).channelId!;
    manager.handleAuthAck(sellerPeerId, { channelId });
    // 10000 signed ahead, nothing counted yet: the prepaid window is used up.
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0', deposit: '100000' }, mux);
    const workerA = '0x1000000000000000000000000000000000000001';
    const workerB = '0x2000000000000000000000000000000000000002';
    const usage = { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n };
    // Two verified answers whose NeedAuths were missed: 8000 and 4000.
    for (const [requestId, worker, cost] of [['req-a', workerA, 8_000n], ['req-b', workerB, 4_000n]] as const) {
      manager.recordWorkerAttribution(sellerPeerId, requestId, worker);
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: cost });
      manager.recordWorkerDelivery(sellerPeerId, requestId, usage);
    }
    mux.sentSpendingAuths.length = 0;
    // The catch-up signs 12000: 10000 already signed plus 2000 new. Both answers are credited in full.
    await manager.extendCurrentSpendingAuth(sellerPeerId, 1n, mux, 12_000n);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(12_000n);
    const sent = mux.sentSpendingAuths[0] as { metadata: string };
    expect(decodeWorkerTail(sent.metadata)).toEqual([
      { worker: workerA, cumulativeAmount: 8_000n },
      { worker: workerB, cumulativeAmount: 4_000n },
    ]);
    // Their usage is signed with them: the records the catch-up counted leave the ledger, so nothing signs it later.
    const signed = decodeSpendingAuthMetadata(sent.metadata);
    expect(signed.cumulativeInputTokens).toBe(2_000n);
    expect(signed.cumulativeOutputTokens).toBe(800n);
    expect(signed.cumulativeRequestCount).toBe(2n);
    // A later signing does not count them again.
    manager.trackPoolSellerRequest(sellerPeerId, 'req-c');
    manager.recordDeliveredResponse(sellerPeerId, 'req-c', { costUsdc: 1_000n });
    await manager.signPerRequestAuth(sellerPeerId, { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-c', service: 'qwen' });
    expect(decodeSpendingAuthMetadata(manager.latestSpendingAuth(sellerPeerId)!.metadata).cumulativeRequestCount).toBe(3n);
  });

  for (const atCeiling of [false, true]) {
    it(`pays the first worker answer after a restart from headroom signed before it, ${atCeiling ? 'at' : 'below'} the reserve ceiling`, async () => {
      const sellerPeerId = fakePeerId(`seller-pool-restart-headroom-${atCeiling}`);
      const reserve = atCeiling ? 10_000n : 100_000n;
      const restart = () => {
        store.close();
        store = new ChannelStore(tempDir);
        manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxPerRequestUsdc: 10_000n, maxReserveAmountUsdc: reserve }), store);
        manager.setSigner(identity.wallet);
        // A request to the pool marks it again before anything is signed.
        manager.markWorkerSeller(sellerPeerId);
      };
      restart();
      mux = createMockPaymentMux();
      await manager.authorizeSpending(sellerPeerId, mux, 10_000n, reserve, TEST_PRICING);
      const channelId = (mux.sentSpendingAuths[0] as Record<string, string>).channelId!;
      manager.handleAuthAck(sellerPeerId, { channelId });
      // 10000 signed ahead of any answer.
      await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0', deposit: reserve.toString() }, mux);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(10_000n);

      restart();
      const worker = '0x1000000000000000000000000000000000000001';
      manager.recordWorkerAttribution(sellerPeerId, 'req-w', worker);
      manager.recordDeliveredResponse(sellerPeerId, 'req-w', { costUsdc: 4_000n });
      manager.recordWorkerDelivery(sellerPeerId, 'req-w', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
      await manager.signPerRequestAuth(sellerPeerId, { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-w', service: 'qwen' });
      // The headroom covers the answer: no more USDC is authorized for it (one base unit carries the
      // credit below the ceiling), and its worker is credited in full.
      const latest = manager.latestSpendingAuth(sellerPeerId)!;
      expect(latest.cumulativeAmount).toBe(atCeiling ? '10000' : '10001');
      expect(decodeWorkerTail(latest.metadata)).toEqual([{ worker, cumulativeAmount: 4_000n }]);

      // And again after another restart: the answer used 4000 of the headroom, and 6000 is left.
      restart();
      manager.recordWorkerAttribution(sellerPeerId, 'req-w2', worker);
      manager.recordDeliveredResponse(sellerPeerId, 'req-w2', { costUsdc: 5_000n });
      manager.recordWorkerDelivery(sellerPeerId, 'req-w2', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
      await manager.signPerRequestAuth(sellerPeerId, { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-w2', service: 'qwen' });
      const next = manager.latestSpendingAuth(sellerPeerId)!;
      expect(next.cumulativeAmount).toBe(atCeiling ? '10000' : '10002');
      expect(decodeWorkerTail(next.metadata)).toEqual([{ worker, cumulativeAmount: 9_000n }]);
    });
  }

  it('frees the worker slots of answers that owe nothing', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-zero-cost');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const workers = Array.from({ length: 8 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`);
    for (const [i, worker] of workers.entries()) {
      const requestId = `req-zero-${i}`;
      manager.recordWorkerAttribution(sellerPeerId, requestId, worker);
      // A short answer on a priced model rounds to zero.
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: 0n });
      manager.recordWorkerDelivery(sellerPeerId, requestId, { inputTokens: 1n, cachedInputTokens: 0n, outputTokens: 1n });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requiredCumulativeAmount: '0', currentAcceptedCumulative: '0', deposit: '1000000',
        requestId, inputTokens: '1', outputTokens: '1', lastRequestCost: '0',
      }, mux);
    }
    // None holds a slot: a ninth worker can be taken on this channel, and no rollover is asked for.
    const ninth = '0x00000000000000000000000000000000000000ff';
    expect(manager.creditableWorkers(sellerPeerId, [ninth])).toEqual([ninth]);
    expect(manager.workerSlotsFull(sellerPeerId)).toBe(false);
    // Each is retired as done: a later claim for one is refused.
    mux.sentSpendingAuths.length = 0;
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requiredCumulativeAmount: '9000', currentAcceptedCumulative: '0', deposit: '1000000',
      requestId: 'req-zero-0', inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000',
    }, mux);
    expect(mux.sentSpendingAuths).toHaveLength(0);
  });

  it('reports a channel whose worker slots are all taken, once nothing on it is outstanding', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-slots');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const usage = { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 10n };
    const workers = Array.from({ length: 8 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`);
    for (const [i, worker] of workers.entries()) {
      const requestId = `req-slot-${i}`;
      manager.recordWorkerAttribution(sellerPeerId, requestId, worker);
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: 100n });
      manager.recordWorkerDelivery(sellerPeerId, requestId, usage);
      await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 100n,
        reportedInputTokens: 100n, reportedOutputTokens: 10n, service: 'qwen', requestId,
      });
    }
    expect(decodeWorkerTail(manager.latestSpendingAuth(sellerPeerId)!.metadata)).toHaveLength(8);
    // A ninth worker can't be credited here.
    expect(manager.creditableWorkers(sellerPeerId, ['0x00000000000000000000000000000000000000ff'])).toEqual([]);
    expect(manager.workerSlotsFull(sellerPeerId)).toBe(true);
    // While a request to one of its workers runs, it is paid on this channel first.
    manager.recordWorkerAttribution(sellerPeerId, 'req-running', workers[0]!);
    expect(manager.workerSlotsFull(sellerPeerId)).toBe(false);
  });

  it('keeps every uncounted worker answer when more arrive than the request ledger holds', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-ledger-cap');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const worker = '0x1000000000000000000000000000000000000001';
    const usage = { inputTokens: 1n, cachedInputTokens: 0n, outputTokens: 1n };
    // Past the ledger's 512 records, with ordinary requests mixed in: those go first.
    for (let i = 0; i < 600; i++) {
      manager.trackPoolSellerRequest(sellerPeerId, `plain-${i}`);
      manager.recordDeliveredResponse(sellerPeerId, `plain-${i}`, { costUsdc: 1n });
      manager.recordWorkerAttribution(sellerPeerId, `req-${i}`, worker);
      manager.recordDeliveredResponse(sellerPeerId, `req-${i}`, { costUsdc: 10n });
      manager.recordWorkerDelivery(sellerPeerId, `req-${i}`, usage);
    }
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 10n,
      reportedInputTokens: 1n, reportedOutputTokens: 1n, service: 'qwen', requestId: 'req-599',
    });
    expect(decodeWorkerTail(payload.metadata)).toEqual([{ worker, cumulativeAmount: 6_000n }]);
  });

  it('credits only the recipient whose answer verified when a request is encrypted for several workers', async () => {
    const sellerPeerId = fakePeerId('seller-colony-pool-recipients');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleAuthAck(sellerPeerId, { channelId });
    const workerA = '0x1000000000000000000000000000000000000001';
    const workerB = '0x2000000000000000000000000000000000000002';
    const outsider = '0x3000000000000000000000000000000000000003';
    const usage = { inputTokens: 100n, cachedInputTokens: 0n, outputTokens: 10n };
    const stats = (requestId: string) => ({
      inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 100n,
      reportedInputTokens: 100n, reportedOutputTokens: 10n, service: 'qwen', requestId,
    });
    // The pool failed over to B: only B is credited.
    manager.recordWorkerAttribution(sellerPeerId, 'req-a', [workerA, workerB]);
    manager.recordDeliveredResponse(sellerPeerId, 'req-a', { costUsdc: 100n });
    manager.recordWorkerDelivery(sellerPeerId, 'req-a', usage, workerB);
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, stats('req-a'));
    expect(decodeWorkerTail(payload.metadata)).toEqual([{ worker: workerB, cumulativeAmount: 100n }]);
    // An answer from a worker outside the set, or one that names no worker, is never paid.
    manager.recordWorkerAttribution(sellerPeerId, 'req-b', [workerA, workerB]);
    manager.recordWorkerDelivery(sellerPeerId, 'req-b', usage, outsider);
    await expect(manager.signPerRequestAuth(sellerPeerId, stats('req-b'))).rejects.toThrow();
    manager.recordWorkerAttribution(sellerPeerId, 'req-c', [workerA, workerB]);
    manager.recordWorkerDelivery(sellerPeerId, 'req-c', usage);
    await expect(manager.signPerRequestAuth(sellerPeerId, stats('req-c'))).rejects.toThrow();
  });

  describe('NeedAuth for colony pool requests', () => {
    const worker = '0x1000000000000000000000000000000000000001';
    const usage = { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n };
    const setup = async (name: string, pricing: typeof TEST_PRICING & { cachedInputUsdPerMillion?: number } = TEST_PRICING) => {
      const sellerPeerId = fakePeerId(name);
      const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, pricing);
      await manager.handleAuthAck(sellerPeerId, { channelId });
      mux.sentSpendingAuths.length = 0;
      manager.recordWorkerAttribution(sellerPeerId, 'req-pool', worker);
      // Priced consistently with TEST_PRICING ($3 in, $15 out per million): 1000 in + 400 out = 9000.
      const needAuth = (claim: { inputTokens: string; outputTokens: string; lastRequestCost: string; cachedInputTokens?: string; freshInputTokens?: string; requiredCumulativeAmount?: string } = { inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000' }) => manager.handleNeedAuth(sellerPeerId, {
        channelId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000',
        requestId: 'req-pool', ...claim,
      }, mux);
      // The worker's answer verified, priced by the buyer first as its request path does.
      const answered = (answerUsage: typeof usage = usage, costUsdc = 9000n) => {
        manager.recordDeliveredResponse(sellerPeerId, 'req-pool', { costUsdc });
        manager.recordWorkerDelivery(sellerPeerId, 'req-pool', answerUsage);
      };
      return { needAuth, sellerPeerId, answered };
    };

    it('waits for the worker\'s answer to verify, then signs and attributes it', async () => {
      const { needAuth, answered } = await setup('seller-pool-verified');
      const pending = needAuth();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mux.sentSpendingAuths).toHaveLength(0);
      answered();
      await pending;
      expect(mux.sentSpendingAuths).toHaveLength(1);
      const sent = mux.sentSpendingAuths[0] as { metadata: string };
      expect(decodeWorkerTail(sent.metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
    });

    it('credits the worker from signed headroom when the answer\'s NeedAuth asks for no more than is signed', async () => {
      const { needAuth, sellerPeerId, answered } = await setup('seller-pool-covered');
      // A seller prompt signs ahead, before the answer: no worker to credit yet.
      await manager.handleNeedAuth(sellerPeerId, { channelId: manager.getActiveSession(sellerPeerId)!.sessionId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000' }, mux);
      const signed = manager.latestSpendingAuth(sellerPeerId)!;
      expect(BigInt(signed.cumulativeAmount)).toBeGreaterThanOrEqual(19_000n);
      expect(decodeWorkerTail(signed.metadata)).toBeNull();
      // The answer's NeedAuth asks for 19000, already signed: the auth is signed again with the worker in its
      // tail, one unit higher, so the pool can settle it even when it already settled the headroom.
      answered();
      mux.sentSpendingAuths.length = 0;
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(1);
      const sent = mux.sentSpendingAuths[0] as { cumulativeAmount: string; metadata: string };
      expect(BigInt(sent.cumulativeAmount)).toBe(BigInt(signed.cumulativeAmount) + 1n);
      expect(decodeWorkerTail(sent.metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
      // Counted once: the same frame again signs nothing.
      mux.sentSpendingAuths.length = 0;
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    it.each(['before', 'while'])('credits the worker without signing past verified cost when another answer is refused %s it signs', async (when) => {
      const { needAuth, sellerPeerId, answered } = await setup(`seller-pool-refused-${when}`);
      await manager.handleNeedAuth(sellerPeerId, { channelId: manager.getActiveSession(sellerPeerId)!.sessionId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000' }, mux);
      const signed = manager.latestSpendingAuth(sellerPeerId)!;
      const refuse = () => manager.recordDeliveredResponse(sellerPeerId, 'wrong-image', { costUsdc: 0n, refused: 'all' });
      const signer = Wallet.createRandom();
      const sign = signer.signTypedData.bind(signer);
      vi.spyOn(signer, 'signTypedData').mockImplementationOnce(async (...args) => {
        const signature = await sign(...args);
        if (when === 'while') refuse();
        return signature;
      });
      manager.setSigner(signer);
      if (when === 'before') refuse();
      answered();
      mux.sentSpendingAuths.length = 0;
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(1);
      const sent = mux.sentSpendingAuths[0] as { cumulativeAmount: string; metadata: string };
      expect(sent.cumulativeAmount).toBe(signed.cumulativeAmount);
      expect(decodeWorkerTail(sent.metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(9000n);
    });

    it('signs a headroom-covered answer\'s usage with its worker credit, and counts it once', async () => {
      const { needAuth, sellerPeerId, answered } = await setup('seller-pool-covered-usage');
      await manager.handleNeedAuth(sellerPeerId, { channelId: manager.getActiveSession(sellerPeerId)!.sessionId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000' }, mux);
      const before = decodeSpendingAuthMetadata(manager.latestSpendingAuth(sellerPeerId)!.metadata);
      answered();
      mux.sentSpendingAuths.length = 0;
      await needAuth();
      // The auth that carries the worker's credit also carries the answer's usage: a settle or close
      // with it hands Stats the full totals.
      const sent = decodeSpendingAuthMetadata((mux.sentSpendingAuths[0] as { metadata: string }).metadata);
      expect(sent.workers).toEqual([{ worker, cumulativeAmount: 9000n }]);
      expect(sent.cumulativeInputTokens).toBe(before.cumulativeInputTokens + 1000n);
      expect(sent.cumulativeOutputTokens).toBe(before.cumulativeOutputTokens + 400n);
      expect(sent.cumulativeRequestCount).toBe(before.cumulativeRequestCount + 1n);
      const close = decodeSpendingAuthMetadata((await manager.buildCloseChannelRequest(sellerPeerId)).metadata!);
      expect(close.cumulativeInputTokens).toBe(sent.cumulativeInputTokens);
      expect(close.cumulativeRequestCount).toBe(sent.cumulativeRequestCount);
      // The seller's frame again, and the buyer's own signing after the response, count nothing more.
      await needAuth();
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-pool',
        reportedInputTokens: 1000n, reportedOutputTokens: 400n,
      });
      const after = decodeSpendingAuthMetadata(payload.metadata);
      expect(after.cumulativeInputTokens).toBe(sent.cumulativeInputTokens);
      expect(after.cumulativeOutputTokens).toBe(sent.cumulativeOutputTokens);
      expect(after.cumulativeRequestCount).toBe(sent.cumulativeRequestCount);
      expect(after.workers).toEqual([{ worker, cumulativeAmount: 9000n }]);
    });

    it('reports the base unit that carries headroom worker credit as spend, on both signing paths', async () => {
      for (const path of ['need-auth', 'after-response'] as const) {
        const { needAuth, sellerPeerId, answered } = await setup(`seller-pool-spend-${path}`);
        const spends: bigint[] = [];
        manager.setSpendListener((event) => { if (event.sellerPeerId === sellerPeerId) spends.push(BigInt(event.amountUsdc)); });
        const before = manager.getCumulativeAmount(sellerPeerId);
        await manager.handleNeedAuth(sellerPeerId, { channelId: manager.getActiveSession(sellerPeerId)!.sessionId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000' }, mux);
        const signed = BigInt(manager.latestSpendingAuth(sellerPeerId)!.cumulativeAmount);
        answered();
        if (path === 'need-auth') await needAuth();
        else await manager.signPerRequestAuth(sellerPeerId, { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-pool' });
        const latest = manager.latestSpendingAuth(sellerPeerId)!;
        expect(decodeWorkerTail(latest.metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
        expect(BigInt(latest.cumulativeAmount)).toBe(signed + 1n);
        // Every unit signed is reported once, the credit-carrying one included.
        expect(spends.reduce((sum, amount) => sum + amount, 0n)).toBe(BigInt(latest.cumulativeAmount) - before);
      }
      manager.setSpendListener(null);
    });

    it('credits a headroom-covered answer once even when sending its authorization fails', async () => {
      const { needAuth, sellerPeerId, answered } = await setup('seller-pool-covered-send-fails');
      await manager.handleNeedAuth(sellerPeerId, { channelId: manager.getActiveSession(sellerPeerId)!.sessionId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000' }, mux);
      const signed = manager.latestSpendingAuth(sellerPeerId)!;
      answered();
      // The transport is gone when the credited authorization goes out.
      const send = mux.sendSpendingAuth;
      mux.sendSpendingAuth = () => { throw new Error('connection closed'); };
      await expect(needAuth()).rejects.toThrow(/connection closed/);
      mux.sendSpendingAuth = send;
      // The authorization was committed: the seller's same NeedAuth again credits nothing more.
      mux.sentSpendingAuths.length = 0;
      await needAuth();
      const latest = manager.latestSpendingAuth(sellerPeerId)!;
      expect(BigInt(latest.cumulativeAmount)).toBe(BigInt(signed.cumulativeAmount) + 1n);
      expect(decodeWorkerTail(latest.metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
    });

    it('signs nothing after the response for a worker answer that authenticated no usage, whatever the buyer estimated', async () => {
      const { sellerPeerId, answered } = await setup('seller-pool-zero-usage');
      const before = manager.getCumulativeAmount(sellerPeerId);
      // The buyer's own parse priced the response at 9000; the worker authenticated nothing.
      answered({ inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n }, 9000n);
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-pool',
      });
      expect(BigInt(payload.cumulativeAmount)).toBe(before);
      expect(decodeWorkerTail(payload.metadata)).toBeNull();
    });

    it('prices a worker answer after the response from its authenticated usage, not a higher estimate', async () => {
      const { sellerPeerId, answered } = await setup('seller-pool-authenticated-price');
      const before = manager.getCumulativeAmount(sellerPeerId);
      // 1000 in + 400 out = 9000 authenticated; the buyer's parse said 20000.
      answered(usage, 20_000n);
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-pool',
      });
      expect(BigInt(payload.cumulativeAmount)).toBe(before + 9000n);
      expect(decodeWorkerTail(payload.metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
    });

    it('lets concurrent requests credit no more workers than a channel holds, counting ones still in flight', async () => {
      const sellerPeerId = fakePeerId('seller-pool-slots');
      const w = (i: number) => `0x${i.toString(16).padStart(40, '0')}`;
      // Seven requests in flight, each to its own worker: one slot is left.
      for (let i = 1; i <= 7; i++) manager.recordWorkerAttribution(sellerPeerId, `req-slot-${i}`, w(i));
      // Two more, chosen before either is answered: the first takes the last slot, the second gets only known workers.
      const first = manager.creditableWorkers(sellerPeerId, [w(8), w(9)]);
      expect(first).toEqual([w(8)]);
      manager.recordWorkerAttribution(sellerPeerId, 'req-slot-8', first);
      expect(manager.creditableWorkers(sellerPeerId, [w(10), w(3)])).toEqual([w(3)]);
      expect(manager.creditableWorkers(sellerPeerId, [w(10)])).toEqual([]);
      // A request whose answer failed credits no one, so its worker's slot is free again.
      manager.recordWorkerDelivery(sellerPeerId, 'req-slot-8', null);
      expect(manager.creditableWorkers(sellerPeerId, [w(10)])).toEqual([w(10)]);
    });

    it('never charges a verified worker answer to a request sent free, on a channel with paid pricing', async () => {
      const { sellerPeerId } = await setup('seller-pool-free-request');
      manager.recordWorkerAttribution(sellerPeerId, 'req-free-worker', worker, true);
      manager.recordWorkerDelivery(sellerPeerId, 'req-free-worker', usage);
      const channelId = manager.getActiveSession(sellerPeerId)!.sessionId;
      const signed = manager.getCumulativeAmount(sellerPeerId);
      // Passes the paid pricing checks (1000 in + 400 out = 9000), so only the free flag refuses it.
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000',
        requestId: 'req-free-worker', inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000',
      }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(0);
      await expect(manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 9000n, requestId: 'req-free-worker', service: 'qwen',
      })).rejects.toThrow(/sent free/);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(signed);
    });

    it('refuses a NeedAuth that arrives before a tampered or truncated answer fails verification', async () => {
      const { needAuth, sellerPeerId } = await setup('seller-pool-fails-later');
      const pending = needAuth();
      await new Promise((resolve) => setTimeout(resolve, 20));
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', null);
      await pending;
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    it('refuses a pool seller\'s claim that drops or changes the request ID after a failed answer', async () => {
      const { sellerPeerId } = await setup('seller-pool-untracked');
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', null);
      const channelId = manager.getActiveSession(sellerPeerId)!.sessionId;
      const claim = { channelId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000', inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000' };
      // No request ID at all, then a fresh one the buyer never sent.
      await manager.handleNeedAuth(sellerPeerId, claim, mux);
      await manager.handleNeedAuth(sellerPeerId, { ...claim, requestId: 'req-invented' }, mux);
      // A zero-cost delivered claim is judged too.
      await manager.handleNeedAuth(sellerPeerId, { ...claim, requestId: 'req-invented-2', lastRequestCost: '0' }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(0);
      await expect(manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 9000n, requestId: 'req-invented', service: 'qwen',
      })).rejects.toThrow(/no verified answer/);
      await expect(manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 9000n,
      })).rejects.toThrow(/no verified answer/);
    });

    it('pays a pool seller for an ordinary request the buyer sent it, and a marked seller only for those', async () => {
      const sellerPeerId = fakePeerId('seller-pool-mixed');
      const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
      await manager.handleAuthAck(sellerPeerId, { channelId });
      mux.sentSpendingAuths.length = 0;
      manager.markWorkerSeller(sellerPeerId);
      const claim = { channelId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000', inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000' };
      manager.recordDeliveredResponse(sellerPeerId, 'req-ordinary', { costUsdc: 9000n });
      await manager.handleNeedAuth(sellerPeerId, { ...claim, requestId: 'req-ordinary' }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(0);
      manager.trackPoolSellerRequest(sellerPeerId, 'req-ordinary');
      await manager.handleNeedAuth(sellerPeerId, { ...claim, requestId: 'req-ordinary' }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(1);
      // Ordinary work is never credited to a worker.
      expect(decodeWorkerTail((mux.sentSpendingAuths[0] as { metadata: string }).metadata)).toBeNull();
    });

    it('does not reopen a pool seller\'s overdraft window on its own headroom prompts', async () => {
      const prompts = async (sellerPeerId: string, pool: boolean) => {
        const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
        await manager.handleAuthAck(sellerPeerId, { channelId });
        if (pool) manager.markWorkerSeller(sellerPeerId);
        mux.sentSpendingAuths.length = 0;
        // Headroom prompts: no request, no delivered cost, each asking past the window.
        for (const required of ['100000', '200000', '300000']) {
          await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: required, currentAcceptedCumulative: '0', deposit: '1000000' }, mux);
        }
        return manager.getCumulativeAmount(sellerPeerId);
      };
      // The pool keeps the one prepaid window ($0.10) and gets nothing more without an answer.
      expect(await prompts(fakePeerId('seller-pool-headroom'), true)).toBe(100_000n);
      expect(mux.sentSpendingAuths).toHaveLength(1);
    });

    it('leaves sellers without colony-pool workers unaffected', async () => {
      const sellerPeerId = fakePeerId('seller-not-a-pool');
      const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
      await manager.handleAuthAck(sellerPeerId, { channelId });
      mux.sentSpendingAuths.length = 0;
      manager.recordDeliveredResponse(sellerPeerId, 'req-any', { costUsdc: 9000n });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000',
        inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000', requestId: 'req-any',
      }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(1);
    });

    it('refuses a NeedAuth that arrives after the answer failed verification', async () => {
      const { needAuth, sellerPeerId } = await setup('seller-pool-failed');
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', null);
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    it('still refuses a failed delivery after later requests evict its record', async () => {
      const { needAuth, sellerPeerId } = await setup('seller-pool-evicted');
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', null);
      // 512 later worker requests (each answered and verified) push req-pool out of the cache.
      for (let i = 0; i < 600; i++) {
        manager.recordWorkerAttribution(sellerPeerId, `req-later-${i}`, worker);
        manager.recordWorkerDelivery(sellerPeerId, `req-later-${i}`, usage);
      }
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(0);
      await expect(manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 9000n, requestId: 'req-pool',
      })).rejects.toThrow(/no verified answer/);
    });

    it('keeps a pending delivery until its answer comes, refusing new worker requests meanwhile', async () => {
      const { needAuth, sellerPeerId, answered } = await setup('seller-pool-pending-kept');
      expect(() => {
        for (let i = 0; i < 600; i++) manager.recordWorkerAttribution(sellerPeerId, `req-later-${i}`, worker);
      }).toThrow(/still awaiting their answers/);
      // req-pool was never evicted: its late answer is judged and its worker credited.
      answered();
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(1);
      expect(decodeWorkerTail((mux.sentSpendingAuths[0] as { metadata: string }).metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
    });

    it('pays no worker answer through another request\'s signing until it verified, nor one evicted unpaid', async () => {
      const { sellerPeerId } = await setup('seller-pool-aggregate');
      // req-pool failed and was then evicted; a late answer for it still arrives, priced.
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', null);
      for (let i = 0; i < 600; i++) {
        manager.recordWorkerAttribution(sellerPeerId, `req-later-${i}`, worker);
        manager.recordWorkerDelivery(sellerPeerId, `req-later-${i}`, null);
      }
      manager.recordDeliveredResponse(sellerPeerId, 'req-pool', { costUsdc: 9000n });
      // Another worker answer is priced but not yet verified.
      manager.recordWorkerAttribution(sellerPeerId, 'req-unverified', worker);
      manager.recordDeliveredResponse(sellerPeerId, 'req-unverified', { costUsdc: 7000n });
      manager.trackPoolSellerRequest(sellerPeerId, 'req-plain');
      manager.recordDeliveredResponse(sellerPeerId, 'req-plain', { costUsdc: 100n });
      const before = manager.getCumulativeAmount(sellerPeerId);
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 100n, requestId: 'req-plain',
      });
      expect(BigInt(payload.cumulativeAmount)).toBe(before + 100n);
      expect(decodeWorkerTail(payload.metadata)).toBeNull();
    });

    it('still pays a verified answer whose NeedAuth comes after later requests filled the cache', async () => {
      const { needAuth, sellerPeerId, answered } = await setup('seller-pool-deferred');
      answered();
      // 600 later worker requests (each failed) would push a record out; a verified answer not yet paid is kept.
      for (let i = 0; i < 600; i++) {
        manager.recordWorkerAttribution(sellerPeerId, `req-later-${i}`, worker);
        manager.recordWorkerDelivery(sellerPeerId, `req-later-${i}`, null);
      }
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(1);
      const sent = mux.sentSpendingAuths[0] as { metadata: string };
      expect(decodeWorkerTail(sent.metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
    });

    it('retires worker answers a free allowance covered, so they never fill the owed limit', async () => {
      const { needAuth, sellerPeerId } = await setup('seller-pool-allowance');
      // More covered answers on a priced service than the owed limit (4,096) allows.
      for (let i = 0; i < 4_200; i++) {
        const id = `req-covered-${i}`;
        manager.recordWorkerAttribution(sellerPeerId, id, worker);
        manager.recordWorkerDelivery(sellerPeerId, id, usage);
        manager.markRequestCovered(sellerPeerId, id);
      }
      expect(() => manager.recordWorkerAttribution(sellerPeerId, 'req-after', worker)).not.toThrow();
      // A covered answer is still never paid for.
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', usage);
      manager.markRequestCovered(sellerPeerId, 'req-pool');
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    it('refuses a NeedAuth from another seller naming a worker request', async () => {
      const { sellerPeerId } = await setup('seller-pool-owner');
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', usage);
      const other = fakePeerId('seller-pool-other');
      const channelId = await manager.authorizeSpending(other, mux, 10_000n, TEST_PRICING);
      await manager.handleAuthAck(other, { channelId });
      mux.sentSpendingAuths.length = 0;
      await manager.handleNeedAuth(other, {
        channelId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000', deposit: '1000000',
        requestId: 'req-pool', inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000',
      }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    it('refuses the first seller\'s NeedAuth after its failed attempt is retried through another seller', async () => {
      const { needAuth, sellerPeerId } = await setup('seller-pool-retried-away');
      manager.recordDeliveredResponse(sellerPeerId, 'req-pool', { costUsdc: 9000n });
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', null);
      const target = fakePeerId('seller-pool-retry-target');
      manager.recordWorkerAttribution(target, 'req-pool', worker);
      manager.recordWorkerDelivery(target, 'req-pool', usage);
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    it('pays an ordinary fallback seller that reuses the request ID of a pool attempt that timed out', async () => {
      const { sellerPeerId: pool } = await setup('seller-pool-timed-out');
      // The pool attempt never answered: the buyer cut it off and failed its delivery.
      manager.endPaidRequest(pool, 'req-pool', false, true);
      manager.recordWorkerDelivery(pool, 'req-pool', null);
      // The same serialized request goes to an ordinary seller, which answers.
      const fallback = fakePeerId('seller-ordinary-fallback');
      const channelId = await manager.authorizeSpending(fallback, mux, 10_000n, TEST_PRICING);
      await manager.handleAuthAck(fallback, { channelId });
      mux.sentSpendingAuths.length = 0;
      manager.recordDeliveredResponse(fallback, 'req-pool', { costUsdc: 9000n });
      await manager.handleNeedAuth(fallback, {
        channelId, requiredCumulativeAmount: '9000', currentAcceptedCumulative: '0', deposit: '1000000',
        requestId: 'req-pool', inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000',
      }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(1);
      expect(manager.getCumulativeAmount(fallback)).toBe(9000n);
      // The buyer's own signing after the response is not refused either.
      manager.recordDeliveredResponse(fallback, 'req-next', { costUsdc: 100n });
      await manager.signPerRequestAuth(fallback, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-next', service: 'qwen',
      });
      // Another pool attempt that fails, then the fallback's answer, paid by the buyer's own signing.
      manager.recordWorkerAttribution(pool, 'req-pool-2', worker);
      manager.endPaidRequest(pool, 'req-pool-2', false, true);
      manager.recordWorkerDelivery(pool, 'req-pool-2', null);
      manager.recordDeliveredResponse(fallback, 'req-pool-2', { costUsdc: 9000n });
      const { payload } = await manager.signPerRequestAuth(fallback, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-pool-2', service: 'qwen',
      });
      expect(BigInt(payload.cumulativeAmount)).toBe(9000n + 100n + 9000n);
      // The pool's own claim for its failed attempt stays refused.
      mux.sentSpendingAuths.length = 0;
      await manager.handleNeedAuth(pool, {
        channelId: manager.getActiveSession(pool)!.sessionId, requiredCumulativeAmount: '19000', currentAcceptedCumulative: '10000',
        deposit: '1000000', requestId: 'req-pool', inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000',
      }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    it('refuses to pay for more tokens than the worker authenticated', async () => {
      const { needAuth, answered } = await setup('seller-pool-inflated');
      // Recorded as delivered, so only the worker's sealed usage can refuse the claim.
      answered();
      // Consistently priced, but for 600 output tokens where the worker sealed 400.
      await needAuth({ inputTokens: '1000', outputTokens: '600', lastRequestCost: '12000' });
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    describe('with cached input', () => {
      // $3 fresh, $0.30 cached, $15 out per million. The worker sealed 1000 input
      // tokens, 900 of them cached: 100 * 3 + 900 * 0.3 + 400 * 15 = 6570.
      const cachedPricing = { ...TEST_PRICING, cachedInputUsdPerMillion: 0.3 };
      const cachedUsage = { inputTokens: 1000n, cachedInputTokens: 900n, outputTokens: 400n };

      describe('announced free in signed metadata', () => {
        // $3 fresh, cache hits free, $15 out: 100 * 3 + 900 * 0 + 400 * 15 = 6300. At the input rate: 9000.
        const announcedPricing = (version: number) => {
          const latest: PeerMetadata = {
            peerId: 'ab'.repeat(20) as PeerMetadata['peerId'], version: METADATA_VERSION, region: 'eu', timestamp: 1_700_000_000_000, signature: 'cd'.repeat(65),
            providers: [{ provider: 'colony-pool', services: ['qwen'], defaultPricing: { ...TEST_PRICING, cachedInputUsdPerMillion: 0 }, maxConcurrency: 1, currentLoad: 0 }],
          };
          const decoded = decodeMetadata(encodeMetadata(getMetadataCodec(version).fromLatest(latest)));
          return mergeProviderAnnouncements(decoded.providers).providerPricing['colony-pool']!.services!['qwen']!;
        };

        it('reads free cache hits from the newest metadata, and as the input price from v19', () => {
          expect(announcedPricing(METADATA_VERSION)).toEqual({ ...TEST_PRICING, cachedInputUsdPerMillion: 0 });
          expect(announcedPricing(19)).toEqual(TEST_PRICING);
        });

        it('signs a worker\'s cache hits at zero when the seller asks for that', async () => {
          const { needAuth, answered } = await setup('seller-pool-free-cache-needauth', announcedPricing(METADATA_VERSION));
          // The buyer's own parse priced the cache hits at the input rate.
          answered(cachedUsage, 9000n);
          await needAuth({ inputTokens: '1000', cachedInputTokens: '900', freshInputTokens: '100', outputTokens: '400', lastRequestCost: '6300', requiredCumulativeAmount: '16300' });
          expect(mux.sentSpendingAuths).toHaveLength(1);
          expect(decodeWorkerTail((mux.sentSpendingAuths[0] as { metadata: string }).metadata)).toEqual([{ worker, cumulativeAmount: 6300n }]);
        });

        it('authorizes a worker\'s cache hits at zero on its own, before a close', async () => {
          const { sellerPeerId, answered } = await setup('seller-pool-free-cache-fallback', announcedPricing(METADATA_VERSION));
          const before = manager.getCumulativeAmount(sellerPeerId);
          answered(cachedUsage, 9000n);
          const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
            inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-pool',
          });
          expect(BigInt(payload.cumulativeAmount)).toBe(before + 6300n);
          expect(decodeWorkerTail(payload.metadata)).toEqual([{ worker, cumulativeAmount: 6300n }]);
        });
      });

      it('signs the authenticated fresh and cached split', async () => {
        const { needAuth, answered } = await setup('seller-pool-cached-ok', cachedPricing);
        answered(cachedUsage, 6570n);
        await needAuth({ inputTokens: '1000', cachedInputTokens: '900', freshInputTokens: '100', outputTokens: '400', lastRequestCost: '6570' });
        expect(mux.sentSpendingAuths).toHaveLength(1);
      });

      it('refuses cached input billed as fresh', async () => {
        const { needAuth, answered } = await setup('seller-pool-cached-as-fresh', cachedPricing);
        answered(cachedUsage, 6570n);
        // Consistently priced for 1000 fresh tokens: 3000 + 6000.
        await needAuth({ inputTokens: '1000', cachedInputTokens: '0', freshInputTokens: '1000', outputTokens: '400', lastRequestCost: '9000' });
        expect(mux.sentSpendingAuths).toHaveLength(0);
      });

      it('refuses cached input billed as fresh when the fresh count is left out', async () => {
        const { needAuth, answered } = await setup('seller-pool-cached-dropped', cachedPricing);
        answered(cachedUsage, 6570n);
        await needAuth({ inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000' });
        expect(mux.sentSpendingAuths).toHaveLength(0);
      });

      it('refuses an inflated cached count', async () => {
        const { needAuth, answered } = await setup('seller-pool-cached-inflated', cachedPricing);
        answered(cachedUsage, 6570n);
        await needAuth({ inputTokens: '1000', cachedInputTokens: '5000', freshInputTokens: '100', outputTokens: '400', lastRequestCost: '7770' });
        expect(mux.sentSpendingAuths).toHaveLength(0);
      });

      // Each reports 1000 input tokens, 900 of them cache hits (the last also a cache write), and 400 out.
      const cacheReports: Array<[string, Record<string, unknown>]> = [
        ['separate cache-hit counts', { prompt_tokens: 1000, completion_tokens: 400, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 }],
        ['cache hits as a subset of input', { input_tokens: 1000, output_tokens: 400, input_tokens_details: { cached_tokens: 900 } }],
        ['the same cache hits twice', { prompt_tokens: 1000, completion_tokens: 400, prompt_tokens_details: { cached_tokens: 900 }, cache_read_input_tokens: 900 }],
        ['cache reads and a cache write', { input_tokens: 50, cache_creation_input_tokens: 50, cache_read_input_tokens: 900, output_tokens: 400 }],
      ];

      it.each(cacheReports)('bills, attributes and verifies a sealed answer reporting %s identically', async (_name, reported) => {
        for (const stream of [false, true]) {
          const { needAuth, answered } = await setup(`seller-pool-cache-${_name}-${stream}`, cachedPricing);
          const workerKey = generateWorkerEncryptionKey();
          const sealed = await sealRequest({ body: enc.encode(JSON.stringify({ model: 'qwen', stream })), worker, workerKey: workerKey.publicKey });
          const { sealer } = openRequest(sealed.body, worker, workerKey);
          let wire: Uint8Array;
          if (stream) {
            const events = `data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: reported })}\n\ndata: [DONE]\n\n`;
            wire = new Uint8Array([...sealer.pushStream(enc.encode(events), 200), ...sealer.finishStream(200)]);
            sealed.opener.pushStream(wire, 200);
          } else {
            wire = sealer.sealBody(enc.encode(JSON.stringify({ choices: [{ message: { content: 'hi' } }], usage: reported })), 200);
            sealed.opener.openBody(wire, 200);
          }
          // The seller bills what it reads from the clear copy, as seller-request-handler does.
          const billed = parseResponseUsage(wire);
          const cost = computeUsageCostUsdc(billed, cachedPricing);
          expect(cost).toBe(6570n);
          // The worker records the same cost as owed.
          expect(answerCostUsdc(usageCounts(sealer.usage), cachedPricing)).toBe(cost);
          // The buyer finds the clear copy matches the sealed one, signs the seller's claim and attributes the same cost.
          const { authenticated, clear } = sealed.opener.usage;
          expect(clear).toEqual(authenticated);
          answered(usageCounts(authenticated), cost);
          mux.sentSpendingAuths.length = 0;
          await needAuth({
            inputTokens: String(billed.inputTokens), cachedInputTokens: String(billed.cachedInputTokens),
            freshInputTokens: String(billed.freshInputTokens), outputTokens: String(billed.outputTokens),
            lastRequestCost: String(cost), requiredCumulativeAmount: String(10_000n + cost),
          });
          expect(mux.sentSpendingAuths).toHaveLength(1);
          expect(decodeWorkerTail((mux.sentSpendingAuths[0] as { metadata: string }).metadata)).toEqual([{ worker, cumulativeAmount: cost }]);
        }
      });

      it('refuses a cost above the authenticated usage even within the estimate tolerance', async () => {
        const { needAuth, answered } = await setup('seller-pool-cached-tolerance', cachedPricing);
        answered(cachedUsage, 6570n);
        await needAuth({ inputTokens: '1000', cachedInputTokens: '900', freshInputTokens: '100', outputTokens: '400', lastRequestCost: '8000' });
        expect(mux.sentSpendingAuths).toHaveLength(0);
      });
    });

    it('prices a per-request auth from the worker\'s authenticated usage, not reported counts', async () => {
      const sellerPeerId = fakePeerId('seller-pool-per-request-usage');
      const { answered } = await setup('seller-pool-per-request-usage');
      answered();
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 9000n, requestId: 'req-pool',
        reportedInputTokens: 50_000n, reportedOutputTokens: 50_000n, service: 'qwen',
      });
      const tokens = decodeMetadataTokens(payload.metadata);
      expect(tokens.inputTokens).toBe(1000n);
      expect(tokens.outputTokens).toBe(400n);
    });

    it('pays a worker\'s authenticated price, not a larger claim within the estimate tolerance', async () => {
      const sellerPeerId = fakePeerId('seller-pool-per-request-cap');
      const { answered } = await setup('seller-pool-per-request-cap');
      answered();
      const before = manager.getCumulativeAmount(sellerPeerId);
      // 1000 in and 400 out price at 9000; 12,000 is within the 1.4x tolerance.
      await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 12_000n, requestId: 'req-pool', service: 'qwen',
      });
      expect(manager.getCumulativeAmount(sellerPeerId) - before).toBe(9000n);
    });

    it('pays nothing for a worker\'s answer that authenticated no usage, instead of estimating from bytes', async () => {
      const sellerPeerId = fakePeerId('seller-pool-per-request-zero');
      await setup('seller-pool-per-request-zero');
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n });
      const before = manager.getCumulativeAmount(sellerPeerId);
      await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-pool', service: 'qwen',
      });
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(before);
    });

    it('a zero-cost NeedAuth cannot clear a failed delivery for a later paid claim', async () => {
      const { needAuth, sellerPeerId } = await setup('seller-pool-zero-cost');
      const before = manager.getCumulativeAmount(sellerPeerId);
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', null);
      await needAuth({ inputTokens: '0', outputTokens: '0', lastRequestCost: '0' });
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(0);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(before);
    });

    it('still owes a verified worker its answer when the pool bills it at zero', async () => {
      const { needAuth, sellerPeerId, answered } = await setup('seller-pool-zero-billed-answer');
      answered();
      const before = manager.getCumulativeAmount(sellerPeerId);
      await needAuth({ inputTokens: '0', outputTokens: '0', lastRequestCost: '0', requiredCumulativeAmount: '0' });
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'req-pool', service: 'qwen',
      });
      expect(manager.getCumulativeAmount(sellerPeerId) - before).toBe(9000n);
      expect(decodeWorkerTail(payload.metadata)).toEqual([{ worker, cumulativeAmount: 9000n }]);
    });

    it('refuses a second claim for a worker request already paid by the buyer', async () => {
      const { needAuth, sellerPeerId } = await setup('seller-pool-buyer-first');
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', usage);
      await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 9000n, requestId: 'req-pool', service: 'qwen',
      });
      const paid = manager.getCumulativeAmount(sellerPeerId);
      mux.sentSpendingAuths.length = 0;
      // The seller's NeedAuth for the same request, asking past what was signed.
      await manager.handleNeedAuth(sellerPeerId, {
        channelId: manager.getActiveSession(sellerPeerId)!.sessionId, requiredCumulativeAmount: (paid + 9000n).toString(),
        currentAcceptedCumulative: paid.toString(), deposit: '1000000',
        requestId: 'req-pool', inputTokens: '1000', outputTokens: '400', lastRequestCost: '9000',
      }, mux);
      expect(mux.sentSpendingAuths).toHaveLength(0);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(paid);
      await needAuth();
      expect(mux.sentSpendingAuths).toHaveLength(0);
    });

    it('does not charge a retired worker request again after its counted entry is trimmed', async () => {
      const { needAuth, sellerPeerId } = await setup('seller-pool-trimmed');
      manager.recordWorkerDelivery(sellerPeerId, 'req-pool', usage);
      await needAuth();
      const paid = manager.getCumulativeAmount(sellerPeerId);
      // 600 later counted requests push req-pool out of the counted-request tracker.
      for (let i = 0; i < 600; i++) {
        manager.trackPoolSellerRequest(sellerPeerId, `req-free-${i}`);
        await manager.signPerRequestAuth(sellerPeerId, {
          inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), sellerClaimedCost: 0n, requestId: `req-free-${i}`,
        });
      }
      const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 9000n, requestId: 'req-pool', service: 'qwen',
      });
      expect(BigInt(payload.cumulativeAmount)).toBe(paid);
    });

    it('never counts verified worker requests toward the unpaid-request limit', () => {
      const sellerPeerId = fakePeerId('seller-pool-healthy');
      // Free (verified, never billed) answers, far past the 16,384 unpaid limit.
      for (let i = 0; i < 17_000; i++) {
        manager.recordWorkerAttribution(sellerPeerId, `req-free-${i}`, worker, true);
        manager.recordWorkerDelivery(sellerPeerId, `req-free-${i}`, usage);
      }
      expect(() => manager.recordWorkerAttribution(sellerPeerId, 'req-next', worker)).not.toThrow();
      // Unanswered ones still count.
      const flaky = fakePeerId('seller-pool-flaky');
      expect(() => {
        for (let i = 0; i < 17_500; i++) {
          manager.recordWorkerAttribution(flaky, `req-lost-${i}`, worker);
          manager.recordWorkerDelivery(flaky, `req-lost-${i}`, null);
        }
      }).toThrow(/Too many unpaid colony-pool requests/);
    });

    it('refuses to sign a per-request auth for an unverified worker answer', async () => {
      await setup('seller-pool-per-request');
      await expect(manager.signPerRequestAuth(fakePeerId('seller-pool-per-request'), {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 100n, requestId: 'req-pool',
      })).rejects.toThrow(/no verified answer/);
    });
  });

  // ── handleNeedAuth ─────────────────────────────────────────────

  it('handleNeedAuth signs within overdraft limit', async () => {
    const sellerPeerId = fakePeerId('seller-needauth');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    mux.sentSpendingAuths.length = 0;

    // Verified cost is 0, so maxSignable = 0 + 100_000 = 100_000
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '10000',
      deposit: '1000000',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const sent = mux.sentSpendingAuths[0] as Record<string, unknown>;
    expect(sent.cumulativeAmount).toBe('50000');
  });

  it('remembers the highest amount the seller reported accepting on the active channel, until it retires', async () => {
    const sellerPeerId = fakePeerId('seller-accepted');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-10', { costUsdc: 10_000n });
    const needAuth = (required: string, accepted: string) => manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'paid-request-10', requiredCumulativeAmount: required, currentAcceptedCumulative: accepted, deposit: '1000000', lastRequestCost: '10000',
    }, mux);

    await needAuth('50000', '40000');
    // A NeedAuth that was overtaken on the wire reports less: the higher one stands.
    await needAuth('20000', '10000');
    const seen = manager.getSellerAcceptedCumulative(sellerPeerId);
    manager.retireSession(sellerPeerId, CHANNEL_STATUS.SETTLED);

    expect({ seen, afterRetire: manager.getSellerAcceptedCumulative(sellerPeerId) }).toEqual({ seen: 40_000n, afterRetire: 0n });
  });

  it('handleNeedAuth signs concurrent NeedAuths one at a time: no lost cost, no lower cumulative after a higher one', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-race');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    mux.sentSpendingAuths.length = 0;
    // The first signature is slow, so without serializing the second would commit first.
    const wallet = Wallet.createRandom();
    let calls = 0;
    const slowFirst = new Proxy(wallet, {
      get(target, property, receiver) {
        if (property !== 'signTypedData') return Reflect.get(target, property, receiver);
        return async (...args: Parameters<Wallet['signTypedData']>) => {
          calls += 1;
          if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 50));
          return target.signTypedData(...args);
        };
      },
    });
    manager.setSigner(slowFirst);

    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-a', { costUsdc: 40_000n });
    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-b', { costUsdc: 40_000n });
    await Promise.all([
      manager.handleNeedAuth(sellerPeerId, { channelId, requestId: 'paid-request-a', requiredCumulativeAmount: '40000', currentAcceptedCumulative: '0', deposit: '1000000', lastRequestCost: '40000' }, mux),
      manager.handleNeedAuth(sellerPeerId, { channelId, requestId: 'paid-request-b', requiredCumulativeAmount: '80000', currentAcceptedCumulative: '0', deposit: '1000000', lastRequestCost: '40000' }, mux),
    ]);

    expect(mux.sentSpendingAuths.map((auth) => (auth as Record<string, unknown>).cumulativeAmount)).toEqual(['40000', '80000']);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(80_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(80_000n);
  });

  it('judges NeedAuths in arrival order while an image NeedAuth waits for its delivery: the image is counted once, never charged again at close', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-image-order');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestBilling('req-image-order', {
      context: {
        sellerPeerId,
        provider: 'openai',
        service: 'gpt-image-2',
        serviceApiProtocol: 'openai-images',
        attributes: { model: 'gpt-image-2', size: '1024x1024' },
      },
      requestFacts: { kind: 'image', image: {} },
      tokenPricing: TEST_PRICING,
      unitModel: { version: 1, components: [{ unit: 'output_images', priceUsd: 0.004, match: { size: '1024x1024' } }] },
    });
    mux.sentSpendingAuths.length = 0;

    const imageCost = 11_750n; // 1000 input + 50 output tokens, plus 2 images at $0.004
    const tokenCost = 40_000n;
    // The image NeedAuth arrives before the buyer saw the images; a token
    // NeedAuth for the next request arrives right behind it.
    manager.recordDeliveredResponse(sellerPeerId, 'req-image-order', { costUsdc: imageCost });
    const image = manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-image-order',
      requiredCumulativeAmount: imageCost.toString(),
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: imageCost.toString(),
      inputTokens: '1000',
      freshInputTokens: '1000',
      cachedInputTokens: '0',
      outputTokens: '50',
      billingUsage: { version: 1, units: { output_images: '2' } },
    }, mux);
    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-9', { costUsdc: tokenCost });
    const token = manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-9',
      requiredCumulativeAmount: (imageCost + tokenCost).toString(),
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: tokenCost.toString(),
    }, mux);
    await new Promise((resolve) => setTimeout(resolve, 30));
    manager.recordObservedUnitUsage('req-image-order', { units: { output_images: 2 } });
    await Promise.all([image, token]);

    expect(mux.sentSpendingAuths.map((auth) => (auth as Record<string, unknown>).cumulativeAmount))
      .toEqual([imageCost.toString(), (imageCost + tokenCost).toString()]);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(imageCost + tokenCost);
    const last = mux.sentSpendingAuths.at(-1) as Record<string, string>;
    expect(decodeMetadataTokens(last.metadata).outputImages).toBe(2n);

    // The buyer-initiated authorization for the same response at close adds nothing.
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: SAMPLE_INPUT,
      outputBytes: SAMPLE_OUTPUT,
      sellerClaimedCost: imageCost,
      reportedInputTokens: 1000n,
      reportedOutputTokens: 50n,
      unitUsage: { units: { output_images: 2 } },
      service: 'gpt-image-2',
      requestId: 'req-image-order',
    });
    expect(BigInt(payload.cumulativeAmount)).toBe(imageCost + tokenCost);
  });

  it('handleNeedAuth resends the signed authorization when a catch-up prompt shows the seller never got it', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-resend');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '50000', currentAcceptedCumulative: '0', deposit: '1000000' }, mux);
    mux.sentSpendingAuths.length = 0;

    // The seller restarted and only accepted 20k: same amount again, never higher.
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '50000', currentAcceptedCumulative: '20000', deposit: '1000000' }, mux);
    expect(mux.sentSpendingAuths.map((auth) => (auth as Record<string, unknown>).cumulativeAmount)).toEqual(['50000']);

    // A post-response NeedAuth for an amount already signed is still ignored (its authorization is in flight).
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '50000', currentAcceptedCumulative: '20000', deposit: '1000000', lastRequestCost: '0' }, mux);
    expect(mux.sentSpendingAuths).toHaveLength(1);
  });

  it('handleNeedAuth refuses to sign for a request the seller served from a free allowance', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-covered');
    const otherSellerPeerId = fakePeerId('seller-needauth-fallback');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    const otherChannelId = await manager.authorizeSpending(otherSellerPeerId, mux, 10_000n, TEST_PRICING);
    mux.sentSpendingAuths.length = 0;
    // The same charge signs once nothing marks it covered (see the last step),
    // so only the covered-request guard refuses it here.
    const needAuth = (id: string) => ({
      channelId: id,
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '10000',
      deposit: '1000000',
      requestId: 'covered-request',
    });
    manager.markRequestCovered(sellerPeerId, 'covered-request');

    await manager.handleNeedAuth(sellerPeerId, needAuth(channelId), mux);
    expect(mux.sentSpendingAuths).toHaveLength(0);
    expect(manager.isRequestCovered(sellerPeerId, 'covered-request')).toBe(true);

    // A fallback seller serving the same request ID is paid normally.
    await manager.handleNeedAuth(otherSellerPeerId, needAuth(otherChannelId), mux);
    expect(mux.sentSpendingAuths).toHaveLength(1);

    // A paid retry to the same seller releases the covered attempt first.
    manager.releaseRequestCoverage(sellerPeerId, 'covered-request');
    await manager.handleNeedAuth(sellerPeerId, needAuth(channelId), mux);
    expect(mux.sentSpendingAuths).toHaveLength(2);
  });

  it('handleNeedAuth propagates durable persistence failures without transmitting', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-persist-fail');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestService('needauth-persist-fail', 'gpt-test');
    manager.recordDeliveredResponse(sellerPeerId, 'needauth-persist-fail', { costUsdc: 141n });
    mux.sentSpendingAuths.length = 0;
    const before = store.getChannel(channelId)!.latestMetadata!;
    const originalCommit = store.commitAuthorization.bind(store);
    Object.assign(store, {
      commitAuthorization: vi.fn()
        .mockRejectedValueOnce(new Error('durable NeedAuth write failed'))
        .mockImplementation(originalCommit),
    });
    const spendEvents: unknown[] = [];
    manager.setSpendListener((event) => spendEvents.push(event));

    const needAuth = {
      channelId,
      requestId: 'needauth-persist-fail',
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '141',
      inputTokens: '12',
      outputTokens: '7',
    };
    await expect(manager.handleNeedAuth(sellerPeerId, needAuth, mux))
      .rejects.toThrow('durable NeedAuth write failed');
    expect(mux.sentSpendingAuths).toHaveLength(0);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(0n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    expect(store.getChannel(channelId)!.latestMetadata).toBe(before);
    expect(decodeSpendingAuthMetadata(before).cumulativeRequestCount).toBe(0n);
    expect(spendEvents).toHaveLength(0);

    await manager.handleNeedAuth(sellerPeerId, needAuth, mux);
    const metadata = decodeSpendingAuthMetadata(store.getChannel(channelId)!.latestMetadata!);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(50_000n);
    expect(metadata.cumulativeRequestCount).toBe(1n);
    expect(metadata.cumulativeInputTokens).toBe(12n);
    expect(metadata.cumulativeOutputTokens).toBe(7n);
    expect(mux.sentSpendingAuths).toHaveLength(1);
    expect(spendEvents).toHaveLength(1);
  });

  it('adopts an externally persisted pending reserve without a reload', () => {
    const sellerPeerId = fakePeerId('seller-external-reserve');
    const now = Date.now();
    const channel = {
      sessionId: '0x' + 'ab'.repeat(32),
      peerId: sellerPeerId,
      role: CHANNEL_ROLE.BUYER,
      sellerEvmAddr: '0x' + 'bc'.repeat(20),
      buyerEvmAddr: identity.wallet.address,
      nonce: 0,
      authMax: '0',
      deadline: Math.floor(now / 1000) + 3600,
      previousSessionId: '0x' + '00'.repeat(32),
      previousConsumption: '0',
      tokensDelivered: '0',
      requestCount: 0,
      reservedAt: now,
      settledAt: null,
      settledAmount: null,
      status: CHANNEL_STATUS.ACTIVE,
      latestBuyerSig: '0x1234',
      latestSpendingAuthSig: null,
      latestMetadata: '0x',
      reserveSalt: '0x' + 'cd'.repeat(32),
      initialReserveAmount: '100000',
      reserveMaxAmount: '100000',
      latestReserveAuthSig: '0x1234',
      latestReserveDeadline: Math.floor(now / 1000) + 3600,
      reserveAuthPending: true,
      confirmedReserveAmount: '0',
      createdAt: now,
      updatedAt: now,
    } satisfies StoredChannel;
    store.upsertChannel(channel);

    manager.adoptPersistedAuthorization(channel);

    expect(manager.hasPendingReserveAuth(sellerPeerId)).toBe(true);
    expect(manager.canReplayReserveAuth(sellerPeerId)).toBe(true);
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(0n);
  });

  it('handleNeedAuth does not attribute unsigned headroom to service amount without reported cost', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-headroom');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestService('req-headroom', 'gpt-5');
    mux.sentSpendingAuths.length = 0;

    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-headroom',
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      inputTokens: '1000',
      cachedInputTokens: '200',
      outputTokens: '100',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const sent = mux.sentSpendingAuths[0] as Record<string, string>;
    expect(sent.cumulativeAmount).toBe('50000');

    const services = decodeMetadataServices(sent.metadata);
    expect(services).toEqual([{
      serviceId: id('gpt-5'),
      cumulativeAmount: 0n,
      cumulativeInputTokens: 0n,
      cumulativeCachedInputTokens: 0n,
      cumulativeOutputTokens: 0n,
      cumulativeRequestCount: 0n,
      cumulativeOutputImages: 0n,
    }]);
  });

  it('attributes an image charge after a headroom NeedAuth races ahead of the response', async () => {
    const sellerPeerId = fakePeerId('seller-image-headroom-race');
    const service = 'qwen-image-3-pro';
    const requestId = 'req-image-headroom-race';
    const unitModel = {
      version: 1 as const,
      components: [{ unit: 'output_images' as const, priceUsd: 0.025 }],
    };
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    manager.trackRequestBilling(requestId, {
      context: {
        sellerPeerId,
        provider: 'openai',
        service,
        serviceApiProtocol: 'openai-images',
        attributes: { model: service },
        unitLimits: { output_images: 1 },
      },
      requestFacts: { kind: 'image', image: { model: service, requestedImages: 1 } },
      unitModel,
    });
    mux.sentSpendingAuths.length = 0;
    manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: 25_000n });

    // This only opens payment headroom. It does not report a delivered image
    // and therefore must not consume the request's service attribution.
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId,
      requiredCumulativeAmount: '10000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
    }, mux);

    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: new Uint8Array(0),
      outputBytes: enc.encode(JSON.stringify({ data: [{ url: 'https://example.test/image.png' }] })),
      sellerClaimedCost: 25_000n,
      reportedInputTokens: 0n,
      reportedCachedInputTokens: 0n,
      reportedOutputTokens: 0n,
      unitUsage: { units: { output_images: 1 } },
      service,
      requestId,
    });

    const services = decodeMetadataServices(payload.metadata);
    expect(services).toEqual([{
      serviceId: id(service),
      cumulativeAmount: 25_000n,
      cumulativeInputTokens: 0n,
      cumulativeCachedInputTokens: 0n,
      cumulativeOutputTokens: 1290n,
      cumulativeRequestCount: 1n,
      cumulativeOutputImages: 1n,
    }]);
  });

  it('signs delivered speech characters and adds none for a speech request that failed', async () => {
    const sellerPeerId = fakePeerId('seller-speech-characters');
    const service = 'tts-model';
    const unitModel = { version: 1 as const, components: [{ unit: 'input_characters' as const, priceUsd: 0.000015 }] };
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    const track = (requestId: string) => manager.trackRequestBilling(requestId, {
      context: {
        sellerPeerId,
        provider: 'openai',
        service,
        serviceApiProtocol: 'openai-audio-speech',
        attributes: { model: service },
        unitLimits: { input_characters: 19 },
      },
      requestFacts: { kind: 'speech', speech: { characters: 19 } },
      unitModel,
    });

    track('req-speech-ok');
    manager.recordDeliveredResponse(sellerPeerId, 'req-speech-ok', { costUsdc: 285n });
    const delivered = await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: new Uint8Array(0),
      outputBytes: new Uint8Array([0xff, 0xfb, 0x90]),
      sellerClaimedCost: 285n,
      reportedInputTokens: 0n,
      reportedCachedInputTokens: 0n,
      reportedOutputTokens: 0n,
      unitUsage: { units: { input_characters: 19 } },
      service,
      requestId: 'req-speech-ok',
    });
    expect(decodeMetadataTokens(delivered.payload.metadata).inputCharacters).toBe(19n);
    expect(decodeSpendingAuthMetadata(delivered.payload.metadata).services[0]).toMatchObject({
      serviceId: id(service),
      cumulativeInputCharacters: 19n,
      cumulativeRequestCount: 1n,
    });

    // Speech billing measures no characters when no audio came back.
    track('req-speech-failed');
    manager.recordDeliveredResponse(sellerPeerId, 'req-speech-failed', { costUsdc: 0n });
    const failed = await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: new Uint8Array(0),
      outputBytes: enc.encode(JSON.stringify({ error: { message: 'upstream failed' } })),
      sellerClaimedCost: 0n,
      reportedInputTokens: 0n,
      reportedCachedInputTokens: 0n,
      reportedOutputTokens: 0n,
      unitUsage: { units: { input_characters: 0 } },
      service,
      requestId: 'req-speech-failed',
    });
    const after = decodeSpendingAuthMetadata(failed.payload.metadata);
    expect(after.cumulativeInputCharacters).toBe(19n);
    expect(after.services[0]).toMatchObject({ cumulativeInputCharacters: 19n, cumulativeRequestCount: 2n });
  });

  it('handleNeedAuth suppresses per-service metadata when disabled', async () => {
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, {
      disableMetadataV2Services: true,
    }), store);
    manager.setSigner(Wallet.createRandom());

    const sellerPeerId = fakePeerId('seller-needauth-no-service-meta');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, CHEAP_PRICING);
    manager.trackRequestService('req-sensitive-needauth', 'sensitive-model');
    mux.sentSpendingAuths.length = 0;

    manager.recordDeliveredResponse(sellerPeerId, 'req-sensitive-needauth', { costUsdc: 100n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-sensitive-needauth',
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '100',
      inputTokens: '1000',
      cachedInputTokens: '200',
      outputTokens: '50',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const sent = mux.sentSpendingAuths[0] as Record<string, string>;
    const meta = decodeMetadataTokens(sent.metadata);
    expect(meta.inputTokens).toBe(1000n);
    expect(meta.outputTokens).toBe(50n);
    expect(decodeMetadataServices(sent.metadata)).toEqual([]);

    const channel = store.getActiveChannelByPeer(sellerPeerId, CHANNEL_ROLE.BUYER);
    expect(channel).not.toBeNull();
    expect(store.getServiceTotals(channel!.sessionId)).toEqual([]);
  });

  it('handleNeedAuth pays a charge but signs no token counts the charge does not cover', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-unpaid-tokens');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestService('req-unpaid-tokens', 'gpt-5');
    mux.sentSpendingAuths.length = 0;

    // 500 billion output tokens at the advertised price cost millions; the seller charged 1000 base units.
    manager.recordDeliveredResponse(sellerPeerId, 'req-unpaid-tokens', { costUsdc: 1000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-unpaid-tokens',
      requiredCumulativeAmount: '1000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '1000',
      inputTokens: '100',
      outputTokens: '500000000000',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const sent = mux.sentSpendingAuths[0] as Record<string, string>;
    expect(BigInt(sent.cumulativeAmount)).toBe(1000n);
    const meta = decodeMetadataTokens(sent.metadata);
    expect(meta.inputTokens).toBe(0n);
    expect(meta.outputTokens).toBe(0n);
  });

  it('handleNeedAuth signs no more tokens than the buyer counted for the response', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-over-observed');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestService('req-over-observed', 'gpt-5');
    mux.sentSpendingAuths.length = 0;

    // The buyer counted 50 output tokens; the seller reports 60, within what its charge covers.
    manager.recordDeliveredResponse(sellerPeerId, 'req-over-observed', {
      costUsdc: 1_000n,
      usage: { inputTokens: 10n, cachedInputTokens: 0n, outputTokens: 50n },
    });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-over-observed',
      requiredCumulativeAmount: '1000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '1000',
      inputTokens: '10',
      outputTokens: '60',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const meta = decodeMetadataTokens((mux.sentSpendingAuths[0] as Record<string, string>).metadata);
    expect(meta.inputTokens).toBe(10n);
    expect(meta.outputTokens).toBe(50n);
  });

  it('handleNeedAuth checks reported token counts against the cost it accepts, not the seller claim', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-capped-claim');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestService('req-capped-claim', 'gpt-5');
    mux.sentSpendingAuths.length = 0;

    // 600 output tokens fit the 10,000 claim, but the buyer's own record caps the cost it accepts at about 140.
    manager.recordDeliveredResponse(sellerPeerId, 'req-capped-claim', { costUsdc: 100n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-capped-claim',
      requiredCumulativeAmount: '10000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '10000',
      inputTokens: '0',
      outputTokens: '600',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const meta = decodeMetadataTokens((mux.sentSpendingAuths[0] as Record<string, string>).metadata);
    expect(meta.outputTokens).toBe(0n);
  });

  it('handleNeedAuth prices the input count it signs, not a smaller fresh count', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-fresh-mismatch');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestService('req-fresh-mismatch', 'gpt-5');
    mux.sentSpendingAuths.length = 0;
    const spendEvents: Array<Record<string, string>> = [];
    manager.setSpendListener((event) => spendEvents.push(event as unknown as Record<string, string>));

    // 100 fresh tokens cover the charge, but the signed input total is a billion, cached 900 million.
    manager.recordDeliveredResponse(sellerPeerId, 'req-fresh-mismatch', { costUsdc: 1000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-fresh-mismatch',
      requiredCumulativeAmount: '1000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '1000',
      inputTokens: '1000000000',
      cachedInputTokens: '900000000',
      freshInputTokens: '100',
      outputTokens: '10',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const meta = decodeMetadataTokens((mux.sentSpendingAuths[0] as Record<string, string>).metadata);
    expect(meta.inputTokens).toBe(0n);
    expect(meta.outputTokens).toBe(0n);
    // The spend event reports what was signed.
    expect(spendEvents).toHaveLength(1);
    expect(spendEvents[0]).toMatchObject({ inputTokens: '0', cachedInputTokens: '0', outputTokens: '0' });
  });

  it('signPerRequestAuth signs no reported token counts the seller\'s charge does not cover', async () => {
    const sellerPeerId = fakePeerId('seller-per-request-unpaid-tokens');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      inputBytes: SAMPLE_INPUT,
      outputBytes: SAMPLE_OUTPUT,
      sellerClaimedCost: 1000n,
      reportedInputTokens: 100n,
      reportedOutputTokens: 500_000_000_000n,
      service: 'gpt-5',
    });

    const meta = decodeMetadataTokens(payload.metadata);
    expect(meta.inputTokens).toBe(0n);
    expect(meta.outputTokens).toBe(0n);
  });

  it('handleNeedAuth rejects positive token/image cost when image unit billingUsage is omitted', async () => {
    const sellerPeerId = fakePeerId('seller-image-unit');
    const channelId = await manager.authorizeSpending(
      sellerPeerId,
      mux,
      10_000n,
      10_000_000n,
    );
    manager.trackRequestBilling('req-image-no-usage', {
      context: {
        sellerPeerId,
        provider: 'openai',
        service: 'gpt-image-2',
        serviceApiProtocol: 'openai-images',
        attributes: { model: 'gpt-image-2', size: '1024x1024' },
      },
      requestFacts: { kind: 'image', image: {} },
      unitModel: {
        version: 1,
        components: [
          { unit: 'output_images', priceUsd: 0.04, match: { size: '1024x1024' } },
        ],
      },
    });
    mux.sentSpendingAuths.length = 0;

    manager.recordDeliveredResponse(sellerPeerId, 'req-image-no-usage', { costUsdc: 40_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-image-no-usage',
      requiredCumulativeAmount: '40000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '40000',
      inputTokens: '0',
      outputTokens: '0',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(0);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
  });

  it('handleNeedAuth rejects image billingUsage whose tier does not match buyer request context', async () => {
    const sellerPeerId = fakePeerId('seller-image-tier');
    const channelId = await manager.authorizeSpending(
      sellerPeerId,
      mux,
      10_000n,
      10_000_000n,
    );
    manager.trackRequestBilling('req-image-tier-mismatch', {
      context: {
        sellerPeerId,
        provider: 'openai',
        service: 'gpt-image-2',
        serviceApiProtocol: 'openai-images',
        attributes: { model: 'gpt-image-2', size: '256x256' },
      },
      requestFacts: { kind: 'image', image: {} },
      unitModel: {
        version: 1,
        components: [
          { unit: 'output_images', priceUsd: 0.04, match: { size: '1024x1024' } },
        ],
      },
    });
    manager.recordObservedUnitUsage('req-image-tier-mismatch', { units: { output_images: 2 } });
    mux.sentSpendingAuths.length = 0;

    manager.recordDeliveredResponse(sellerPeerId, 'req-image-tier-mismatch', { costUsdc: 40_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-image-tier-mismatch',
      requiredCumulativeAmount: '40000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '40000',
      inputTokens: '0',
      outputTokens: '0',
      billingUsage: {
        version: 1,
        units: { output_images: '1' },
      },
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(0);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
  });

  it('handleNeedAuth accepts token pricing plus validated image unit surcharge', async () => {
    const sellerPeerId = fakePeerId('seller-image-hybrid');
    const channelId = await manager.authorizeSpending(
      sellerPeerId,
      mux,
      10_000n,
      TEST_PRICING,
    );
    const imageModel = {
      version: 1 as const,
      components: [
        { unit: 'output_images' as const, priceUsd: 0.004, match: { size: '1024x1024' } },
      ],
    };
    manager.trackRequestBilling('req-image-hybrid', {
      context: {
        sellerPeerId,
        provider: 'openai',
        service: 'gpt-image-2',
        serviceApiProtocol: 'openai-images',
        attributes: { model: 'gpt-image-2', size: '1024x1024' },
      },
      requestFacts: { kind: 'image', image: {} },
      tokenPricing: TEST_PRICING,
      unitModel: imageModel,
    });
    manager.recordObservedUnitUsage('req-image-hybrid', { units: { output_images: 2 } });
    mux.sentSpendingAuths.length = 0;

    const tokenCost = 3_750n; // 1000 input at $3/M + 50 output at $15/M
    const imageCost = 8_000n;
    const totalCost = tokenCost + imageCost;
    manager.recordDeliveredResponse(sellerPeerId, 'req-image-hybrid', { costUsdc: totalCost });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-image-hybrid',
      requiredCumulativeAmount: totalCost.toString(),
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: totalCost.toString(),
      inputTokens: '1000',
      freshInputTokens: '1000',
      cachedInputTokens: '0',
      outputTokens: '50',
      billingUsage: {
        version: 1,
        units: { output_images: '2' },
      },
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(totalCost);
    const sent = mux.sentSpendingAuths[0] as Record<string, string>;
    const totals = decodeMetadataTokens(sent.metadata);
    expect(totals.inputTokens).toBe(1000n);
    expect(totals.outputTokens).toBe(50n + 2n * 1290n);
    expect(totals.outputImages).toBe(2n);
  });

  it('handleNeedAuth pays a video exactly its price: no token tolerance above it', async () => {
    const sellerPeerId = fakePeerId('seller-video-exact');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    const unitModel = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.1 }] };
    const captured = captureUnitBillingContext({
      sellerPeerId,
      provider: 'venice',
      service: 'wan-2.5',
      serviceApiProtocol: 'venice-video',
      request: {
        requestId: 'req-video-exact',
        method: 'POST',
        path: '/api/v1/video/queue',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'wan-2.5', prompt: 'An ant', duration: '8s' })),
      },
    });
    manager.trackRequestBilling('req-video-exact', {
      context: captured.context,
      requestFacts: captured.requestFacts,
      estimatedCostUsdc: 800_000n,
      unitModel,
    });
    manager.recordObservedUnitUsage('req-video-exact', { units: { video_seconds: 8 } });
    manager.recordDeliveredResponse(sellerPeerId, 'req-video-exact', { costUsdc: 800_000n });
    mux.sentSpendingAuths.length = 0;
    const needAuth = (cost: bigint) => ({
      channelId,
      requestId: 'req-video-exact',
      requiredCumulativeAmount: cost.toString(),
      currentAcceptedCumulative: '0',
      deposit: '5000000',
      lastRequestCost: cost.toString(),
      inputTokens: '0',
      outputTokens: '0',
      billingUsage: { version: 1 as const, units: { video_seconds: '8' } },
    });

    // $1.00 is within the 1.4x tolerance of $0.80, but a video's price is exact.
    await manager.handleNeedAuth(sellerPeerId, needAuth(1_000_000n), mux);
    expect(mux.sentSpendingAuths.length).toBe(0);
    await manager.handleNeedAuth(sellerPeerId, needAuth(800_000n), mux);
    expect(mux.sentSpendingAuths.length).toBe(1);
  });

  it('handleNeedAuth rejects image billingUsage claiming more images than the buyer observed', async () => {
    const sellerPeerId = fakePeerId('seller-image-observed');
    const channelId = await manager.authorizeSpending(
      sellerPeerId,
      mux,
      10_000n,
      TEST_PRICING,
    );
    manager.trackRequestBilling('req-image-observed', {
      context: {
        sellerPeerId,
        provider: 'openai',
        service: 'gpt-image-2',
        serviceApiProtocol: 'openai-images',
        attributes: { model: 'gpt-image-2', size: '1024x1024' },
      },
      requestFacts: { kind: 'image', image: {} },
      unitModel: {
        version: 1,
        components: [
          { unit: 'output_images', priceUsd: 0.04, match: { size: '1024x1024' } },
        ],
      },
    });
    manager.recordObservedUnitUsage('req-image-observed', { units: { output_images: 1 } });
    mux.sentSpendingAuths.length = 0;

    manager.recordDeliveredResponse(sellerPeerId, 'req-image-observed', { costUsdc: 80_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-image-observed',
      requiredCumulativeAmount: '80000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '80000',
      inputTokens: '0',
      outputTokens: '0',
      billingUsage: {
        version: 1,
        units: { output_images: '2' },
      },
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(0);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
  });

  describe('a channel whose seller charged for images of another size than asked for', () => {
    const sellerPeerId = fakePeerId('seller-image-size');
    const IMAGE = 40_000n;
    const images = (count: bigint) => ({ units: { output_images: Number(count) } });
    const signed = () => manager.getCumulativeAmount(sellerPeerId);

    async function openChannel(): Promise<string> {
      const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
      await manager.handleAuthAck(sellerPeerId, { channelId });
      return channelId;
    }
    /** The buyer read `requestId`'s answer: it owes `right` images, and refused some or all of the others. */
    function receiveImages(requestId: string, right: bigint, refused?: 'all' | 'some'): void {
      manager.trackRequestBilling(requestId, {
        context: { sellerPeerId, provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images', attributes: { model: 'image', size: '1536x1024' } },
        requestFacts: { kind: 'image', image: {} },
        unitModel: { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] },
      });
      manager.recordObservedUnitUsage(requestId, images(right));
      manager.recordDeliveredResponse(sellerPeerId, requestId, {
        costUsdc: right * IMAGE, service: 'image', ...(refused ? { refused } : {}),
        usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n, unitUsage: images(right) },
      });
    }
    const receiveChat = (requestId: string, costUsdc: bigint) => manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc });
    const prompt = (channelId: string, required: bigint) => manager.handleNeedAuth(sellerPeerId, {
      channelId, requiredCumulativeAmount: required.toString(), currentAcceptedCumulative: signed().toString(), deposit: '10000000',
    }, mux);
    const claim = (channelId: string, requestId: string, cost: bigint, required: bigint, count?: bigint) => manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId, requiredCumulativeAmount: required.toString(), currentAcceptedCumulative: signed().toString(), deposit: '10000000',
      lastRequestCost: cost.toString(), inputTokens: '0', outputTokens: count === undefined ? (cost / 15n + 1n).toString() : '0',
      ...(count === undefined ? {} : { billingUsage: { version: 1 as const, units: { output_images: count.toString() } } }),
    }, mux);

    it('signs nothing for a claim that names the refused answer, however often it comes', async () => {
      const channelId = await openChannel();
      receiveImages('wrong', 0n, 'all');
      mux.sentSpendingAuths.length = 0;
      await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
      await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
      expect(mux.sentSpendingAuths).toEqual([]);
      expect(signed()).toBe(0n);
    });

    it('signs nothing for a later prompt that names no request', async () => {
      const channelId = await openChannel();
      receiveImages('wrong', 0n, 'all');
      // Before its claim, and after it.
      await prompt(channelId, IMAGE);
      await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
      await prompt(channelId, IMAGE);
      expect(signed()).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('signs nothing for a 402 that asks for it, and still pays what is owed', async () => {
      const channelId = await openChannel();
      receiveImages('wrong', 0n, 'all');
      await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, IMAGE);
      expect(signed()).toBe(0n);
      // An answer whose claim never came is owed: the 402 pays for it, and for it alone.
      receiveChat('chat', 1_000n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, IMAGE + 1_000n);
      expect(signed()).toBe(1_000n);
      // A prompt never counts such an answer, on any channel; the next 402 does.
      receiveChat('chat-2', 500n);
      await prompt(channelId, IMAGE + 1_500n);
      expect(signed()).toBe(1_000n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, IMAGE + 1_500n);
      expect(signed()).toBe(1_500n);
    });

    it('signs only the cost of a later answer, whose claim carries the refused charge in its total', async () => {
      const channelId = await openChannel();
      receiveImages('wrong', 0n, 'all');
      await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
      receiveChat('chat', 1_000n);
      await claim(channelId, 'chat', 1_000n, IMAGE + 1_000n);
      expect(signed()).toBe(1_000n);
    });

    it('signs only the right images of a mixed answer, for a claim, a prompt and a 402 that bill all', async () => {
      const channelId = await openChannel();
      receiveImages('mixed', 1n, 'some');
      await claim(channelId, 'mixed', 2n * IMAGE, 2n * IMAGE, 2n);
      expect(signed()).toBe(IMAGE);
      await prompt(channelId, 2n * IMAGE);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 2n * IMAGE);
      expect(signed()).toBe(IMAGE);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE);
      const last = mux.sentSpendingAuths.at(-1) as SpendingAuthPayload;
      expect(decodeMetadataTokens(last.metadata).outputImages).toBe(1n);
    });

    it('judges claims that arrive together in turn', async () => {
      const channelId = await openChannel();
      receiveImages('wrong', 0n, 'all');
      receiveChat('chat', 1_000n);
      receiveImages('right', 1n);
      await Promise.all([
        prompt(channelId, IMAGE),
        claim(channelId, 'wrong', IMAGE, IMAGE, 1n),
        claim(channelId, 'chat', 1_000n, IMAGE + 1_000n),
        claim(channelId, 'right', IMAGE, 2n * IMAGE + 1_000n, 1n),
      ]);
      expect(signed()).toBe(IMAGE + 1_000n);
    });

    it('closes at what it signed, and starts the next channel clean', async () => {
      const channelId = await openChannel();
      receiveImages('mixed', 1n, 'some');
      await claim(channelId, 'mixed', 2n * IMAGE, 2n * IMAGE, 2n);
      const close = await manager.buildCloseChannelRequest(sellerPeerId);
      expect(close.cumulativeAmount).toBe(IMAGE.toString());
      // The seller asks once more before it closes.
      await prompt(channelId, 2n * IMAGE);
      expect(signed()).toBe(IMAGE);

      manager.retireSession(sellerPeerId, CHANNEL_STATUS.GHOST);
      const next = await openChannel();
      expect(next).not.toBe(channelId);
      // The new channel's total holds no refused charge: a prompt fits the overdraft window again.
      await prompt(next, 5_000n);
      expect(signed()).toBe(5_000n);
    });

    it('remembers the refusal after a restart', async () => {
      const channelId = await openChannel();
      receiveChat('chat', 1_000n);
      await claim(channelId, 'chat', 1_000n, 1_000n);
      receiveImages('wrong', 0n, 'all');
      const restart = () => {
        manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
        manager.setSigner(identity.wallet);
      };
      restart();
      await prompt(channelId, IMAGE + 1_000n);
      expect(signed()).toBe(1_000n);
      // Also once later answers were signed for.
      receiveChat('chat-2', 500n);
      await claim(channelId, 'chat-2', 500n, IMAGE + 1_500n);
      restart();
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, IMAGE + 1_500n);
      expect(signed()).toBe(1_500n);
    });

    const restart = () => {
      manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
      manager.setSigner(identity.wallet);
    };

    type Frames = (channelId: string) => Promise<unknown>;
    it.each<[string, () => void, Frames, bigint]>([
      ['a zero-cost frame after the claim', () => receiveImages('wrong', 0n, 'all'), async (channelId) => {
        await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
        await claim(channelId, 'wrong', 0n, 0n, 0n);
      }, 0n],
      ['a zero-cost frame after the claim, with the charge in its total', () => receiveImages('wrong', 0n, 'all'), async (channelId) => {
        await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
        await claim(channelId, 'wrong', 0n, IMAGE, 0n);
      }, 0n],
      ['a first zero-cost frame with the charge in its total', () => receiveImages('wrong', 0n, 'all'), async (channelId) => {
        await claim(channelId, 'wrong', 0n, IMAGE, 0n);
        await claim(channelId, 'wrong', 0n, 0n, 0n);
      }, 0n],
      ['a claim after a zero-cost frame', () => receiveImages('wrong', 0n, 'all'), async (channelId) => {
        await claim(channelId, 'wrong', 0n, 0n, 0n);
        await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
      }, 0n],
      ['a zero-cost frame after an overclaim for a mixed answer', () => receiveImages('mixed', 1n, 'some'), async (channelId) => {
        await claim(channelId, 'mixed', 2n * IMAGE, 2n * IMAGE, 2n);
        await claim(channelId, 'mixed', 0n, IMAGE, 0n);
        await claim(channelId, 'mixed', 0n, 2n * IMAGE, 0n);
      }, IMAGE],
      ['a zero-cost frame for a mixed answer', () => receiveImages('mixed', 1n, 'some'), (channelId) => claim(channelId, 'mixed', 0n, 0n, 0n), 0n],
      ['a zero-cost frame for a mixed answer, with every image in its total', () => receiveImages('mixed', 1n, 'some'),
        (channelId) => claim(channelId, 'mixed', 0n, 2n * IMAGE, 0n), 0n],
      ['a claim for the right image of a mixed answer, with every image in its total', () => receiveImages('mixed', 1n, 'some'),
        (channelId) => claim(channelId, 'mixed', IMAGE, 2n * IMAGE, 1n), IMAGE],
      ['a zero-cost frame for the answer, which leaves the charge out', () => receiveImages('wrong', 0n, 'all'), (channelId) => claim(channelId, 'wrong', 0n, 0n, 0n), 0n],
      ['a claim for the right image of a mixed answer, which leaves the other out', () => receiveImages('mixed', 1n, 'some'), (channelId) => claim(channelId, 'mixed', IMAGE, IMAGE, 1n), IMAGE],
      ['a claim, then a zero-cost frame, both before the answer', () => {
        manager.trackRequestBillingContext('wrong', { sellerPeerId, provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images', attributes: {} });
        manager.holdRequestBilling('wrong');
      }, async (channelId) => {
        await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
        await claim(channelId, 'wrong', 0n, 0n, 0n);
        manager.recordDeliveredResponse(sellerPeerId, 'wrong', { costUsdc: 0n, refused: 'all' });
      }, 0n],
      ['a claim before the answer and a zero-cost frame after it', () => {}, async (channelId) => {
        await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
        receiveImages('wrong', 0n, 'all');
        await claim(channelId, 'wrong', 0n, 0n, 0n);
      }, 0n],
      ['a zero-cost frame, then one with the charge in its total', () => receiveImages('wrong', 0n, 'all'), async (channelId) => {
        await claim(channelId, 'wrong', 0n, 0n, 0n);
        await claim(channelId, 'wrong', 0n, IMAGE, 0n);
      }, 0n],
      ['a zero-cost frame, then a claim once the request went on to another seller', () => receiveImages('wrong', 0n, 'all'), async (channelId) => {
        await claim(channelId, 'wrong', 0n, 0n, 0n);
        manager.trackRequestBillingContext('wrong', { sellerPeerId: fakePeerId('seller-next'), provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images', attributes: {} });
        await claim(channelId, 'wrong', IMAGE, IMAGE, 1n);
      }, 0n],
      ['a cost that is no number', () => receiveImages('wrong', 0n, 'all'), (channelId) => manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId: 'wrong', requiredCumulativeAmount: '0', currentAcceptedCumulative: '0', deposit: '10000000', lastRequestCost: 'none',
      }, mux).catch(() => {}), 0n],
      ['a zero-cost frame for a mixed answer with a charge in its total, then a claim for the right image', () => receiveImages('mixed', 1n, 'some'), async (channelId) => {
        await claim(channelId, 'mixed', 0n, IMAGE, 0n);
        await claim(channelId, 'mixed', IMAGE, IMAGE, 1n);
      }, IMAGE],
      ['a claim for the right image of a mixed answer, then one for both', () => receiveImages('mixed', 1n, 'some'), async (channelId) => {
        await claim(channelId, 'mixed', IMAGE, IMAGE, 1n);
        await claim(channelId, 'mixed', 2n * IMAGE, 2n * IMAGE, 2n);
      }, IMAGE],
      ['a rejected claim for a mixed answer, which charges for no image', () => receiveImages('mixed', 1n, 'some'), (channelId) => claim(channelId, 'mixed', IMAGE, IMAGE, 0n), 0n],
      ['a rejected claim for a mixed answer whose billing context expired', () => {
        receiveImages('mixed', 1n, 'some');
        manager.clearRequestBilling('mixed');
      }, (channelId) => claim(channelId, 'mixed', IMAGE, IMAGE, 1n), 0n],
      ['a claim for a mixed answer the buyer could not price', () => manager.recordDeliveredResponse(sellerPeerId, 'unpriced', { costUsdc: 0n, refused: 'some' }),
        (channelId) => claim(channelId, 'unpriced', 2n * IMAGE, 2n * IMAGE, 2n), 0n],
    ])('never pays the refused images for %s, then a prompt', async (_name, receive, frames, owed) => {
      const channelId = await openChannel();
      receive();
      await frames(channelId);
      expect(signed()).toBe(owed);
      await prompt(channelId, 2n * IMAGE);
      expect(signed()).toBe(owed);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(owed);
      restart();
      await prompt(channelId, 2n * IMAGE);
      expect(signed()).toBe(owed);
    });

    it('is not reopened by a stale claim for a mixed answer', async () => {
      const channelId = await openChannel();
      await prompt(channelId, IMAGE);
      receiveImages('mixed', 1n, 'some');
      await claim(channelId, 'mixed', IMAGE, IMAGE, 1n);
      await prompt(channelId, 2n * IMAGE);
      expect(signed()).toBe(IMAGE);
    });

    it('pays honest answers in full after a refusal', async () => {
      const channelId = await openChannel();
      receiveImages('wrong', 0n, 'all');
      await claim(channelId, 'wrong', 0n, 0n, 0n);
      receiveChat('chat', 1_000n);
      await claim(channelId, 'chat', 1_000n, 1_000n);
      receiveImages('right', 2n);
      await claim(channelId, 'right', 2n * IMAGE, 2n * IMAGE + 1_000n, 2n);
      expect(signed()).toBe(2n * IMAGE + 1_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(2n * IMAGE + 1_000n);
    });

    // TEST_PRICING: 15 per output token.
    it.each<[string, { right: bigint; tokens?: bigint; reported?: bigint; cost: bigint; paid: bigint }]>([
      ['three of four images', { right: 3n, cost: 4n * IMAGE, paid: 3n * IMAGE }],
      ['one of two images, at more than its price', { right: 1n, cost: 55_000n, paid: IMAGE }],
      ['three of four images and tokens that would cover the fourth', { right: 3n, tokens: 8_000n, reported: 8_000n, cost: 4n * IMAGE + 120_000n, paid: 3n * IMAGE + 120_000n }],
      ['one of two images, at more than its price, with tokens it does not report', { right: 1n, tokens: 1_000n, cost: 45_000n, paid: IMAGE }],
      ['one of two images, at the price of both, with many tokens it does not report', { right: 1n, tokens: 8_000n, cost: 2n * IMAGE, paid: IMAGE }],
      ['one of two images, at the price of both, and some of its tokens', { right: 1n, tokens: 8_000n, reported: 300n, cost: 2n * IMAGE, paid: IMAGE + 4_500n }],
      ['three of four images, and the few more tokens it counted', { right: 3n, tokens: 1_000n, reported: 1_200n, cost: 3n * IMAGE + 18_000n, paid: 3n * IMAGE + 18_000n }],
      ['three of four images, and far more tokens than it used', { right: 3n, tokens: 1_000n, reported: 3_000n, cost: 3n * IMAGE + 45_000n, paid: 3n * IMAGE + 15_000n }],
    ])('pays the accepted images of a mixed answer at their exact price: %s', async (_name, { right, tokens = 0n, reported = 0n, cost, paid }) => {
      const channelId = await openChannel();
      receiveImages('mixed', right, 'some');
      manager.recordDeliveredResponse(sellerPeerId, 'mixed', {
        costUsdc: right * IMAGE + tokens * 15n, imageCostUsdc: right * IMAGE, service: 'image', refused: 'some',
        usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: tokens, unitUsage: images(right) },
      });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId: 'mixed', requiredCumulativeAmount: cost.toString(), currentAcceptedCumulative: '0', deposit: '10000000',
        lastRequestCost: cost.toString(), inputTokens: '0', outputTokens: reported.toString(),
        billingUsage: { version: 1, units: { output_images: right.toString() } },
      }, mux);
      expect(signed()).toBe(paid);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(paid);
      await prompt(channelId, cost + 2n * IMAGE);
      expect(signed()).toBe(paid);
    });

    // Fresh input 3, cached 0.3 and output 15 per token. `seen` and `claimed` are [fresh, cached, output].
    type Counts = [fresh: number, cached: number, output: number];
    it.each<[string, { seen: Counts; claimed: Counts; count?: bigint; cost: bigint; paid: bigint; signs: Counts }]>([
      ['cached input claimed as fresh, with both images', { seen: [0, 1_000, 1_000], claimed: [1_000, 0, 0], count: 2n, cost: 83_000n, paid: IMAGE, signs: [0, 0, 0] }],
      ['cached input claimed as fresh, with the right image', { seen: [0, 1_000, 1_000], claimed: [1_000, 0, 0], cost: 43_000n, paid: IMAGE, signs: [0, 0, 0] }],
      ['cached input claimed as fresh, with the right image at the price of both', { seen: [0, 1_000, 1_000], claimed: [1_000, 0, 0], cost: 83_000n, paid: IMAGE, signs: [0, 0, 0] }],
      ['partly cached input claimed as all fresh', { seen: [200, 800, 1_000], claimed: [1_000, 0, 0], cost: 43_000n, paid: IMAGE + 600n, signs: [200, 0, 0] }],
      ['output it did not give, in place of input it leaves out', { seen: [1_000, 0, 0], claimed: [0, 0, 200], cost: 43_000n, paid: IMAGE, signs: [0, 0, 0] }],
      ['its tokens as they are', { seen: [200, 800, 1_000], claimed: [200, 800, 1_000], cost: 55_840n, paid: IMAGE + 15_840n, signs: [200, 800, 1_000] }],
    ])('judges each kind of token in a mixed answer on its own: %s', async (_name, { seen, claimed, count = 1n, cost, paid, signs }) => {
      const pricing = { inputUsdPerMillion: 3, cachedInputUsdPerMillion: 0.3, outputUsdPerMillion: 15 };
      const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, pricing);
      await manager.handleAuthAck(sellerPeerId, { channelId });
      receiveImages('mixed', 1n, 'some');
      manager.recordDeliveredResponse(sellerPeerId, 'mixed', {
        costUsdc: IMAGE + BigInt(seen[0] * 3 + seen[1] * 0.3 + seen[2] * 15), imageCostUsdc: IMAGE, service: 'image', refused: 'some',
        usage: { inputTokens: BigInt(seen[0] + seen[1]), cachedInputTokens: BigInt(seen[1]), outputTokens: BigInt(seen[2]), unitUsage: images(1n) },
      });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId: 'mixed', requiredCumulativeAmount: cost.toString(), currentAcceptedCumulative: '0', deposit: '10000000',
        lastRequestCost: cost.toString(), inputTokens: `${claimed[0] + claimed[1]}`, freshInputTokens: `${claimed[0]}`,
        cachedInputTokens: `${claimed[1]}`, outputTokens: `${claimed[2]}`,
        billingUsage: { version: 1, units: { output_images: count.toString() } },
      }, mux);
      expect(signed()).toBe(paid);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(paid);
      // The counts signed with the charge are the ones it pays for.
      const metadata = decodeSpendingAuthMetadata(manager.latestSpendingAuth(sellerPeerId)!.metadata);
      const counts = {
        cumulativeInputTokens: BigInt(signs[0] + signs[1]), cumulativeOutputTokens: BigInt(signs[2]) + OUTPUT_IMAGE_TOKEN_EQUIVALENT,
        cumulativeRequestCount: 1n, cumulativeOutputImages: 1n,
      };
      expect(metadata).toMatchObject(counts);
      expect(metadata.services).toMatchObject([{ ...counts, cumulativeCachedInputTokens: BigInt(signs[1]) }]);
    });

    // Fresh input 3, cached 0.3 and output 15 per token: this buyer counted 1000 cached input and 1000 output tokens.
    const receiveMixed = (freshInput = 0n) => {
      receiveImages('mixed', 1n, 'some');
      manager.recordDeliveredResponse(sellerPeerId, 'mixed', {
        costUsdc: IMAGE + 15_300n + 3n * freshInput, imageCostUsdc: IMAGE, service: 'image', refused: 'some',
        sentPricing: { inputUsdPerMillion: 3, cachedInputUsdPerMillion: 0.3, outputUsdPerMillion: 15 },
        usage: { inputTokens: 1_000n + freshInput, cachedInputTokens: 1_000n, outputTokens: 1_000n, unitUsage: images(1n) },
      });
    };
    const claimMixed = (channelId: string, cost: bigint, tokens: Record<string, string>) => manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'mixed', requiredCumulativeAmount: cost.toString(), currentAcceptedCumulative: '0', deposit: '10000000',
      lastRequestCost: cost.toString(), cachedInputTokens: '0', outputTokens: '0', ...tokens,
      billingUsage: { version: 1, units: { output_images: '1' } },
    }, mux);
    const imageOnly = {
      cumulativeInputTokens: 0n, cumulativeOutputTokens: OUTPUT_IMAGE_TOKEN_EQUIVALENT, cumulativeRequestCount: 1n, cumulativeOutputImages: 1n,
    };
    const signedMetadata = () => decodeSpendingAuthMetadata(manager.latestSpendingAuth(sellerPeerId)!.metadata);

    const nextSignings: [string, () => Promise<unknown>][] = [
      ['for that answer', () => manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'mixed', service: 'image', unitUsage: images(1n),
        reportedInputTokens: 1_000n, reportedCachedInputTokens: 1_000n, reportedOutputTokens: 1_000n,
      })],
      ['for another answer', async () => {
        manager.recordDeliveredResponse(sellerPeerId, 'free', { costUsdc: 0n });
        await manager.signPerRequestAuth(sellerPeerId, { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, requestId: 'gone', sellerClaimedCost: 0n });
      }],
    ];
    it.each(nextSignings)('signs only the tokens paid for when what was signed ahead covers a mixed answer, with the next signing %s', async (_name, signNext) => {
      const channelId = await openChannel();
      await prompt(channelId, 50_000n);
      expect(signed()).toBe(50_000n);
      receiveMixed();
      await claimMixed(channelId, 43_000n, { inputTokens: '1000', freshInputTokens: '1000' });
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE);
      await signNext();
      expect(signedMetadata()).toMatchObject(imageOnly);
      expect(signedMetadata().services.reduce((sum, { cumulativeCachedInputTokens }) => sum + cumulativeCachedInputTokens, 0n)).toBe(0n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE);
      expect(signed()).toBe(50_000n);
    });

    it.each<[string, (() => Promise<unknown>) | null]>([['at once', null], ...nextSignings])('signs cached input claimed over what a mixed answer had as no fresh input: %s', async (_name, signNext) => {
      const channelId = await openChannel();
      if (signNext) await prompt(channelId, 50_000n);
      receiveMixed(1_000n);
      // 1400 cached input tokens at 0.3, within the tolerance on the 1000 it had. Its 1000 fresh ones are not billed.
      await claimMixed(channelId, IMAGE + 420n, { inputTokens: '1400', freshInputTokens: '0', cachedInputTokens: '1400' });
      await signNext?.();
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE + 420n);
      expect(signed()).toBe(signNext ? 50_000n : IMAGE + 420n);
      const { services, ...total } = signedMetadata();
      expect(total).toMatchObject({ ...imageOnly, cumulativeInputTokens: 1_000n });
      expect(services.reduce((sum, { cumulativeCachedInputTokens }) => sum + cumulativeCachedInputTokens, 0n)).toBe(1_000n);
    });

    it('signs no input a claim for a mixed answer states in total and bills in no part', async () => {
      const channelId = await openChannel();
      receiveMixed();
      await claimMixed(channelId, IMAGE, { inputTokens: '1000', freshInputTokens: '0' });
      expect(signed()).toBe(IMAGE);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE);
      expect(signedMetadata()).toMatchObject(imageOnly);
    });

    it('signs the cached input of a mixed answer in the total too when its seller counts it apart, and pays the claim in full', async () => {
      const channelId = await openChannel();
      receiveMixed();
      // Within the cost tolerance: 1010 cached input tokens at 0.3 are 303.
      const cost = IMAGE + 15_303n;
      await claimMixed(channelId, cost, { inputTokens: '0', freshInputTokens: '0', cachedInputTokens: '1010', outputTokens: '1000' });
      expect(signed()).toBe(cost);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(cost);
      expect(signedMetadata()).toMatchObject({ cumulativeInputTokens: 1_000n, cumulativeOutputTokens: 1_000n + OUTPUT_IMAGE_TOKEN_EQUIVALENT });
      expect(signedMetadata().services[0]!.cumulativeCachedInputTokens).toBe(1_000n);
    });

    describe('from an older seller, which reads its usage higher', () => {
      const OLDER = 3n * IMAGE;
      const worker = '0x' + '77'.repeat(20);
      /** The worker's own usage: 1000 input tokens (3000) as this buyer reads it, 40000 (OLDER) as an older seller does. */
      const authenticated = {
        inputTokens: 1_000n, cachedInputTokens: 0n, outputTokens: 0n,
        beforeDetailsSubset: { inputTokens: 40_000n, cachedInputTokens: 0n, outputTokens: 0n },
      };
      const olderClaim = async (channelId: string) => {
        const required = (signed() + OLDER).toString();
        await manager.handleNeedAuth(sellerPeerId, {
          channelId, requestId: 'answer', requiredCumulativeAmount: required, currentAcceptedCumulative: signed().toString(), deposit: '10000000',
          lastRequestCost: OLDER.toString(), inputTokens: '40000', outputTokens: '0',
        }, mux);
        await prompt(channelId, BigInt(required));
      };

      it.each<[string, Partial<Parameters<BuyerPaymentManager['recordDeliveredResponse']>[2]>, bigint]>([
        ['an ordinary answer is paid by that reading', {}, OLDER],
        ['an answer refused whole is not paid', { refused: 'all', costUsdc: 0n }, 0n],
        ['a partly refused answer is paid only what this buyer counts', { refused: 'some', imageCostUsdc: 0n }, 3_000n],
        ['a partly refused answer this buyer cannot price is not paid', { refused: 'some', costUsdc: 0n }, 0n],
        ['a partly refused answer that was cut off is not paid', { refused: 'some', costUsdc: 0n, cutOff: true, usage: undefined }, 0n],
      ])('%s, as this buyer or a pool worker reported its usage', async (_name, delivered, paid) => {
        const record = () => manager.recordDeliveredResponse(sellerPeerId, 'answer', {
          costUsdc: 3_000n, olderSellerCostUsdc: OLDER, usage: { inputTokens: 1_000n, cachedInputTokens: 0n, outputTokens: 0n }, ...delivered,
        });
        const deliver = () => manager.recordWorkerDelivery(sellerPeerId, 'answer', authenticated, worker);
        for (const steps of [[record], [record, deliver], [deliver, record]]) {
          const channelId = await openChannel();
          // The channel signs verified cost only, so what is signed below is what the answer earned.
          manager.disputeChannel(sellerPeerId);
          if (steps.length > 1) manager.recordWorkerAttribution(sellerPeerId, 'answer', worker);
          for (const step of steps) step();
          await olderClaim(channelId);
          expect(manager.getVerifiedCost(sellerPeerId)).toBe(paid);
          expect(signed()).toBe(paid);
          manager.retireSession(sellerPeerId, CHANNEL_STATUS.SETTLED, paid);
        }
      });

      it('no image of a mixed answer is paid for it, beyond the right ones', async () => {
        const channelId = await openChannel();
        receiveImages('mixed', 1n, 'some');
        manager.recordDeliveredResponse(sellerPeerId, 'mixed', {
          costUsdc: IMAGE, imageCostUsdc: IMAGE, olderSellerCostUsdc: 2n * IMAGE, service: 'image', refused: 'some',
          usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n, unitUsage: images(1n) },
        });
        for (const count of [1n, 2n]) await claim(channelId, 'mixed', 2n * IMAGE, 2n * IMAGE, count);
        await prompt(channelId, 2n * IMAGE);
        expect(signed()).toBe(IMAGE);
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE);
      });
    });

    /** Holds the buyer's next signature until `release`. */
    function pauseNextSignature() {
      let release!: () => void;
      let arrive!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const signing = new Promise<void>((resolve) => { arrive = resolve; });
      const signer = Wallet.createRandom();
      const sign = signer.signTypedData.bind(signer);
      vi.spyOn(signer, 'signTypedData').mockImplementationOnce(async (...args) => {
        arrive();
        await released;
        return sign(...args);
      });
      manager.setSigner(signer);
      return { signing, release };
    }

    it.each<[string, Frames, bigint]>([
      ['a prompt', (channelId) => prompt(channelId, IMAGE + 1_000n), 0n],
      ['the claim of another answer', (channelId) => claim(channelId, 'chat', 1_000n, IMAGE + 1_000n), 1_000n],
      ['a 402', () => manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, IMAGE + 1_000n), 1_000n],
      ['the buyer\'s own signing', () => manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, reportedOutputTokens: 100n, sellerClaimedCost: 1_500n,
      }), 2_500n],
    ])('signs no more than is owed when the answer is refused while %s is being signed', async (_name, sign, owed) => {
      const channelId = await openChannel();
      receiveChat('chat', 1_000n);
      mux.sentSpendingAuths.length = 0;
      const { signing, release } = pauseNextSignature();
      const done = sign(channelId);
      await signing;
      receiveImages('wrong', 0n, 'all');
      release();
      await done;
      expect(signed()).toBe(owed);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(owed);
      expect(store.getChannel(channelId)?.authMax).toBe(owed.toString());
      expect((mux.sentSpendingAuths as SpendingAuthPayload[]).every(({ cumulativeAmount }) => BigInt(cumulativeAmount) <= owed)).toBe(true);
    });

    it('never signs lower than before when the answer is refused while more is being signed', async () => {
      const channelId = await openChannel();
      await prompt(channelId, IMAGE);
      const { signing, release } = pauseNextSignature();
      const done = manager.signPerRequestAuth(sellerPeerId, {
        inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, reportedOutputTokens: 100n, sellerClaimedCost: 1_500n,
      });
      await signing;
      receiveImages('wrong', 0n, 'all');
      release();
      expect((await done).payload.cumulativeAmount).toBe(IMAGE.toString());
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_500n);
    });

    it('does not take what it signed ahead as verified after a restart', async () => {
      const channelId = await openChannel();
      await prompt(channelId, IMAGE);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      receiveImages('wrong', 0n, 'all');
      restart();
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      receiveChat('chat', 1_000n);
      await claim(channelId, 'chat', 1_000n, IMAGE + 1_000n);
      expect(signed()).toBe(IMAGE);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_000n);
      // That cost was counted without a new signature: it is remembered too.
      restart();
      expect(signed()).toBe(IMAGE);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_000n);
    });

    it.each(['before', 'after'])('counts the same with a restart %s the refusal', async (order) => {
      const channelId = await openChannel();
      await prompt(channelId, IMAGE);
      if (order === 'before') restart();
      receiveImages('wrong', 0n, 'all');
      if (order === 'after') restart();
      receiveChat('chat', 1_000n);
      await claim(channelId, 'chat', 1_000n, IMAGE + 1_000n);
      expect(signed()).toBe(IMAGE);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_000n);
    });

    it.each(['before', 'after', 'without'])('still pays later answers when earlier ones were covered by headroom, with a restart %s the refusal', async (order) => {
      const channelId = await openChannel();
      await prompt(channelId, IMAGE);
      receiveImages('right', 1n);
      mux.sentSpendingAuths.length = 0;
      // Counted once, however often it is claimed, and nothing more is signed for it.
      await claim(channelId, 'right', IMAGE, IMAGE, 1n);
      await claim(channelId, 'right', IMAGE, IMAGE, 1n);
      expect(mux.sentSpendingAuths).toEqual([]);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE);
      if (order === 'before') restart();
      receiveImages('wrong', 0n, 'all');
      if (order === 'after') restart();
      receiveChat('chat', 1_000n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, IMAGE + 1_000n);
      expect(signed()).toBe(IMAGE + 1_000n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE + 1_000n);
    });

    it.each([
      ['covered by headroom', IMAGE],
      ['past what is signed', 0n],
    ])('counts nothing for a claim over its own total, %s, and still pays one that adds up', async (_name, headroom) => {
      const channelId = await openChannel();
      if (headroom > 0n) await prompt(channelId, headroom);
      receiveImages('mixed', 1n, 'some');
      await claim(channelId, 'mixed', 2n * IMAGE, IMAGE, 2n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      expect(signed()).toBe(headroom);
      await claim(channelId, 'mixed', IMAGE / 2n, IMAGE, 1n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE / 2n);
      receiveChat('chat', IMAGE / 2n);
      await claim(channelId, 'chat', IMAGE / 2n, 2n * IMAGE);
      expect(signed()).toBe(IMAGE);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE);
    });

    it('keeps the refusal and the open answers when its own channel is adopted again', async () => {
      const channelId = await openChannel();
      await prompt(channelId, 1_000n);
      receiveChat('chat', 1_500n);
      receiveImages('wrong', 0n, 'all');
      const row = store.getChannel(channelId)!;
      for (const sessionId of [channelId, `0x${channelId.slice(2).toUpperCase()}`]) {
        manager.adoptPersistedAuthorization({ ...row, sessionId, workerCreditDue: null });
        expect(signed()).toBe(1_000n);
        expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
      }
      await prompt(channelId, IMAGE);
      expect(signed()).toBe(1_000n);
      await manager.extendCurrentSpendingAuth(sellerPeerId, 1n, mux, IMAGE);
      expect(signed()).toBe(1_500n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_500n);
    });

    it('counts nothing for a claim below the signed amount that the buyer cannot verify', async () => {
      const channelId = await openChannel();
      await prompt(channelId, 2n * IMAGE);
      receiveImages('right', 1n);
      await claim(channelId, 'never-sent', IMAGE, IMAGE, 1n);
      await claim(channelId, 'right', IMAGE, IMAGE, 2n);
      await claim(channelId, 'right', IMAGE, IMAGE - 1n, 1n);
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    });

    it('stores no verified cost while it is all that is signed, and takes a channel stored without one as fully verified', async () => {
      const channelId = await openChannel();
      receiveChat('chat', 1_000n);
      await claim(channelId, 'chat', 1_000n, 1_000n);
      expect(store.getChannel(channelId)!.workerCreditDue ?? null).toBeNull();
      await prompt(channelId, IMAGE);
      expect(JSON.parse(store.getChannel(channelId)!.workerCreditDue!)).toMatchObject({ verifiedCost: '1000', cumulative: IMAGE.toString(), due: [] });
      store.upsertChannel({ ...store.getChannel(channelId)!, workerCreditDue: null });
      restart();
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(IMAGE);
    });

    it('remembers cost counted after a restart on a colony pool\'s channel, before the pool is known as one again', async () => {
      const channelId = await openChannel();
      manager.markWorkerSeller(sellerPeerId);
      await prompt(channelId, IMAGE);
      receiveImages('wrong', 0n, 'all');
      restart();
      expect(manager.isWorkerSeller(sellerPeerId)).toBe(false);
      receiveChat('chat', 1_000n);
      await claim(channelId, 'chat', 1_000n, IMAGE + 1_000n);
      restart();
      expect(manager.getVerifiedCost(sellerPeerId)).toBe(1_000n);
    });

    it('holds after more refusals than it keeps records of', async () => {
      const channelId = await openChannel();
      const REFUSED = 1_100;
      for (let i = 0; i < REFUSED; i += 1) manager.recordDeliveredResponse(sellerPeerId, `wrong-${i}`, { costUsdc: 0n, refused: 'all' });
      for (let i = 0; i < REFUSED; i += 1) await claim(channelId, `wrong-${i}`, 0n, 0n, 0n);
      await prompt(channelId, IMAGE);
      expect(signed()).toBe(0n);
    });
  });

  describe('billing context of a request that is still running', () => {
    const track = (requestId: string) => manager.trackRequestBillingContext(requestId, {
      sellerPeerId: fakePeerId('seller-held'), provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images', attributes: {},
    });
    afterEach(() => { vi.useRealTimers(); });

    it('outlives the cache time, and is kept for as long again once the request ends', () => {
      vi.useFakeTimers();
      manager.holdRequestBilling('running');
      track('running');
      track('ended');
      vi.advanceTimersByTime(20 * 60_000);
      expect(manager.getRequestBilling('ended')).toBeUndefined();
      expect(manager.getRequestBilling('running')).toBeDefined();
      manager.releaseRequestBilling('running');
      vi.advanceTimersByTime(4 * 60_000);
      expect(manager.getRequestBilling('running')).toBeDefined();
      vi.advanceTimersByTime(2 * 60_000);
      expect(manager.getRequestBilling('running')).toBeUndefined();
    });

    it('is kept when the request goes on, on the seller\'s next channel', async () => {
      const sellerPeerId = fakePeerId('seller-held');
      const open = async () => {
        const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
        await manager.handleAuthAck(sellerPeerId, { channelId });
        return channelId;
      };
      const frame = (channelId: string, required: bigint, lastRequestCost?: string) => manager.handleNeedAuth(sellerPeerId, {
        channelId, requiredCumulativeAmount: required.toString(), currentAcceptedCumulative: '0', deposit: '10000000',
        ...(lastRequestCost === undefined ? {} : { requestId: 'running', lastRequestCost, inputTokens: '0', outputTokens: '0' }),
      }, mux);
      const first = await open();
      manager.holdRequestBilling('running');
      track('running');
      track('ended');
      await frame(first, 0n, '0');
      manager.retireSession(sellerPeerId, CHANNEL_STATUS.GHOST);
      expect(manager.getRequestBilling('ended')).toBeUndefined();
      expect(manager.getRequestBilling('running')).toBeDefined();
      // What the seller billed for it on the old channel settles nothing on this one.
      const second = await open();
      manager.recordDeliveredResponse(sellerPeerId, 'running', { costUsdc: 0n, refused: 'all' });
      await frame(second, 40_000n);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(0n);
    });

    it('is kept when a frame that bills nothing for the request comes before its answer', async () => {
      const sellerPeerId = fakePeerId('seller-held');
      const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
      await manager.handleAuthAck(sellerPeerId, { channelId });
      manager.holdRequestBilling('running');
      track('running');
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId: 'running', requiredCumulativeAmount: '5000', currentAcceptedCumulative: '0', deposit: '10000000',
        lastRequestCost: '0', inputTokens: '0', outputTokens: '0',
      }, mux);
      expect(manager.getCumulativeAmount(sellerPeerId)).toBe(5_000n);
      expect(manager.getRequestBilling('running')).toBeDefined();
    });

    it('is kept once the request ends, however many others still run', () => {
      for (let i = 0; i < 513; i += 1) {
        manager.holdRequestBilling(`running-${i}`);
        track(`running-${i}`);
      }
      manager.releaseRequestBilling('running-0');
      expect(manager.getRequestBilling('running-0')).toBeDefined();
      // Those that ended make room for one another.
      for (let i = 0; i < 512; i += 1) track(`ended-${i}`);
      expect(manager.getRequestBilling('running-0')).toBeUndefined();
      expect(manager.getRequestBilling('ended-0')).toBeDefined();
    });

    it('is not evicted by newer requests', () => {
      manager.holdRequestBilling('running');
      track('running');
      track('ended');
      for (let i = 0; i < 600; i += 1) track(`other-${i}`);
      expect(manager.getRequestBilling('ended')).toBeUndefined();
      expect(manager.getRequestBilling('running')).toBeDefined();
    });
  });

  it('handleNeedAuth keeps a pending request\'s billing context through a catch-up prompt that names it', async () => {
    const sellerPeerId = fakePeerId('seller-catch-up-billing');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    const context = {
      sellerPeerId,
      provider: 'openai',
      service: 'gpt-image-2',
      serviceApiProtocol: 'openai-images' as const,
      attributes: { model: 'gpt-image-2', size: '1024x1024' },
    };
    manager.trackRequestBillingContext('req-image-pending', context);

    // A catch-up for earlier spend arrives while the image request is still being served.
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'req-image-pending', requiredCumulativeAmount: '40000', currentAcceptedCumulative: '0', deposit: '1000000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(40_000n);
    expect(manager.getRequestBilling('req-image-pending')?.context).toEqual(context);
  });

  it('handleNeedAuth rejects positive cost for free-default image billing', async () => {
    const sellerPeerId = fakePeerId('seller-image-free');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestBillingContext('req-image-free', {
      sellerPeerId,
      provider: 'openai',
      service: 'gpt-image-2',
      serviceApiProtocol: 'openai-images',
      attributes: { model: 'gpt-image-2', size: '1024x1024' },
    });
    mux.sentSpendingAuths.length = 0;

    manager.recordDeliveredResponse(sellerPeerId, 'req-image-free', { costUsdc: 40_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-image-free',
      requiredCumulativeAmount: '40000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '40000',
      inputTokens: '0',
      outputTokens: '0',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(0);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
  });

  it('handleNeedAuth refuses a cost claim for a request signPerRequestAuth paid, and counts its service totals once', async () => {
    const sellerPeerId = fakePeerId('seller-service-dedup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, CHEAP_PRICING);
    manager.trackRequestService('req-dedup', 'gpt-5');
    manager.recordDeliveredResponse(sellerPeerId, 'req-dedup', { costUsdc: 100n });

    await manager.signPerRequestAuth(
      sellerPeerId,
      {
        inputBytes: SAMPLE_INPUT,
        outputBytes: SAMPLE_OUTPUT,
        sellerClaimedCost: 100n,
        reportedInputTokens: 1000n,
        reportedCachedInputTokens: 200n,
        reportedOutputTokens: 50n,
        service: 'gpt-5',
        requestId: 'req-dedup',
      },
    );

    // The seller charges the same request again: it is already paid, so the claim is refused.
    mux.sentSpendingAuths.length = 0;
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-dedup',
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '100',
      inputTokens: '1000',
      cachedInputTokens: '200',
      outputTokens: '50',
    }, mux);
    expect(mux.sentSpendingAuths.length).toBe(0);

    // The seller then asks for headroom: the auth signed for it counts the request once.
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const sent = mux.sentSpendingAuths[0] as Record<string, string>;
    const services = decodeMetadataServices(sent.metadata);
    expect(services).toEqual([{
      serviceId: id('gpt-5'),
      cumulativeAmount: 100n,
      cumulativeInputTokens: 1000n,
      cumulativeCachedInputTokens: 200n,
      cumulativeOutputTokens: 50n,
      cumulativeRequestCount: 1n,
      cumulativeOutputImages: 0n,
    }]);
  });

  it('signPerRequestAuth does not charge again for a request already paid through NeedAuth', async () => {
    const sellerPeerId = fakePeerId('seller-cost-dedup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId });

    // The seller's NeedAuth for the chat arrives first and is paid.
    manager.recordDeliveredResponse(sellerPeerId, 'chat-1', { costUsdc: 20_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-1', requiredCumulativeAmount: '20000', currentAcceptedCumulative: '0',
      deposit: '1000000', lastRequestCost: '20000', inputTokens: '1000', outputTokens: '1133',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(20_000n);

    // The post-response auth for the same chat (e.g. flushed before a close) must not add its cost again.
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      requestId: 'chat-1', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(),
      sellerClaimedCost: 20_000n, reportedInputTokens: 1000n, reportedOutputTokens: 1133n,
    });
    expect(BigInt(payload.cumulativeAmount)).toBe(20_000n);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(20_000n);
  });

  it('signPerRequestAuth signs the remainder of a request NeedAuth capped at the reserve ceiling', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());

    const sellerPeerId = fakePeerId('seller-cost-dedup-capped');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 100_000n);
    manager.handleAuthAck(sellerPeerId, { channelId });

    manager.recordDeliveredResponse(sellerPeerId, 'chat-1', { costUsdc: 60_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-1', requiredCumulativeAmount: '60000', currentAcceptedCumulative: '0',
      deposit: '1000000', lastRequestCost: '60000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(60_000n);

    // chat-2 costs 50_000, but NeedAuth can only sign up to the 100_000 ceiling before topping up.
    manager.recordDeliveredResponse(sellerPeerId, 'chat-2', { costUsdc: 50_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-2', requiredCumulativeAmount: '110000', currentAcceptedCumulative: '60000',
      deposit: '1000000', lastRequestCost: '50000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_000n);

    // The post-response auth (e.g. flushed before a close) signs the 10_000 NeedAuth left unsigned.
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      requestId: 'chat-2', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(),
      sellerClaimedCost: 50_000n,
    });
    expect(BigInt(payload.cumulativeAmount)).toBe(110_000n);

    // Once paid in full, a repeat must not charge it again.
    const repeat = await manager.signPerRequestAuth(sellerPeerId, {
      requestId: 'chat-2', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(),
      sellerClaimedCost: 50_000n,
    });
    expect(BigInt(repeat.payload.cumulativeAmount)).toBe(110_000n);
  });

  it('attributes the whole cost of a ceiling-capped worker request to its worker', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    const worker = '0x1000000000000000000000000000000000000001';
    const sellerPeerId = fakePeerId('seller-pool-capped');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 100_000n);
    manager.handleAuthAck(sellerPeerId, { channelId });

    manager.recordDeliveredResponse(sellerPeerId, 'chat-1', { costUsdc: 60_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-1', requiredCumulativeAmount: '60000', currentAcceptedCumulative: '0',
      deposit: '1000000', lastRequestCost: '60000',
    }, mux);
    manager.recordWorkerAttribution(sellerPeerId, 'chat-2', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'chat-2', { costUsdc: 50_000n });
    manager.recordWorkerDelivery(sellerPeerId, 'chat-2', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
    // 50_000, of which NeedAuth signs 40_000 up to the ceiling.
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-2', requiredCumulativeAmount: '110000', currentAcceptedCumulative: '60000',
      deposit: '1000000', lastRequestCost: '50000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_000n);
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      requestId: 'chat-2', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), sellerClaimedCost: 50_000n,
    });
    expect(BigInt(payload.cumulativeAmount)).toBe(110_000n);
    expect(decodeWorkerTail(payload.metadata)).toEqual([{ worker, cumulativeAmount: 50_000n }]);
  });

  it('keeps a ceiling-capped worker request through cache eviction until its remainder is signed', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    const worker = '0x1000000000000000000000000000000000000001';
    const other = '0x2000000000000000000000000000000000000002';
    const sellerPeerId = fakePeerId('seller-pool-capped-evicted');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 100_000n);
    manager.handleAuthAck(sellerPeerId, { channelId });

    manager.recordDeliveredResponse(sellerPeerId, 'chat-1', { costUsdc: 60_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-1', requiredCumulativeAmount: '60000', currentAcceptedCumulative: '0',
      deposit: '1000000', lastRequestCost: '60000',
    }, mux);
    manager.recordWorkerAttribution(sellerPeerId, 'chat-2', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'chat-2', { costUsdc: 50_000n });
    manager.recordWorkerDelivery(sellerPeerId, 'chat-2', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
    // 50_000, of which NeedAuth signs 40_000 up to the ceiling.
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-2', requiredCumulativeAmount: '110000', currentAcceptedCumulative: '60000',
      deposit: '1000000', lastRequestCost: '50000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_000n);

    // Many newer worker requests (more than the delivery cache holds) arrive before the remainder is signed.
    for (let i = 0; i < 600; i++) {
      manager.recordWorkerAttribution(sellerPeerId, `later-${i}`, other);
      manager.recordWorkerDelivery(sellerPeerId, `later-${i}`, i % 2 === 0 ? { inputTokens: 1n, cachedInputTokens: 0n, outputTokens: 1n } : null);
    }

    // The reserve grows: the 10_000 left is signed and still credited to chat-2's worker.
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      requestId: 'chat-2', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), sellerClaimedCost: 50_000n,
    });
    expect(BigInt(payload.cumulativeAmount)).toBe(110_000n);
    expect(decodeWorkerTail(payload.metadata)).toEqual([{ worker, cumulativeAmount: 50_000n }]);
  });

  it('lets NeedAuth collect a ceiling-capped worker remainder after cache eviction', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    const worker = '0x1000000000000000000000000000000000000001';
    const other = '0x2000000000000000000000000000000000000002';
    const sellerPeerId = fakePeerId('seller-pool-capped-evicted-needauth');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 100_000n);
    manager.handleAuthAck(sellerPeerId, { channelId });

    manager.recordDeliveredResponse(sellerPeerId, 'chat-1', { costUsdc: 60_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-1', requiredCumulativeAmount: '60000', currentAcceptedCumulative: '0',
      deposit: '1000000', lastRequestCost: '60000',
    }, mux);
    manager.recordWorkerAttribution(sellerPeerId, 'chat-2', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'chat-2', { costUsdc: 50_000n });
    manager.recordWorkerDelivery(sellerPeerId, 'chat-2', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-2', requiredCumulativeAmount: '110000', currentAcceptedCumulative: '60000',
      deposit: '1000000', lastRequestCost: '50000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_000n);

    for (let i = 0; i < 600; i++) {
      manager.recordWorkerAttribution(sellerPeerId, `later-${i}`, other);
      manager.recordWorkerDelivery(sellerPeerId, `later-${i}`, i % 2 === 0 ? { inputTokens: 1n, cachedInputTokens: 0n, outputTokens: 1n } : null);
    }

    // The seller prompts for the remainder (its cost was counted already): it stays chat-2's worker's.
    for (let attempt = 0; attempt < 2 && manager.getCumulativeAmount(sellerPeerId) < 110_000n; attempt++) {
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId: 'chat-2', requiredCumulativeAmount: '110000', currentAcceptedCumulative: '100000',
        deposit: '1000000',
      }, mux);
    }
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(110_000n);
    const last = mux.sentSpendingAuths.at(-1) as { metadata: string };
    expect(decodeWorkerTail(last.metadata)).toEqual([{ worker, cumulativeAmount: 50_000n }]);
  });

  it('attributes the remainder NeedAuth signs after a capped post-response auth to the worker', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    const worker = '0x1000000000000000000000000000000000000001';
    const sellerPeerId = fakePeerId('seller-pool-capped-buyer-first');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 100_000n);
    manager.handleAuthAck(sellerPeerId, { channelId });

    manager.recordDeliveredResponse(sellerPeerId, 'chat-1', { costUsdc: 60_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-1', requiredCumulativeAmount: '60000', currentAcceptedCumulative: '0',
      deposit: '1000000', lastRequestCost: '60000',
    }, mux);
    manager.recordWorkerAttribution(sellerPeerId, 'chat-2', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'chat-2', { costUsdc: 50_000n });
    manager.recordWorkerDelivery(sellerPeerId, 'chat-2', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
    const first = await manager.signPerRequestAuth(sellerPeerId, {
      requestId: 'chat-2', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), sellerClaimedCost: 50_000n,
    });
    expect(BigInt(first.payload.cumulativeAmount)).toBe(100_000n);
    for (let attempt = 0; attempt < 2 && manager.getCumulativeAmount(sellerPeerId) < 110_000n; attempt++) {
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId: 'chat-2', requiredCumulativeAmount: '110000', currentAcceptedCumulative: '100000',
        deposit: '1000000',
      }, mux);
    }
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(110_000n);
    const last = mux.sentSpendingAuths.at(-1) as { metadata: string };
    expect(decodeWorkerTail(last.metadata)).toEqual([{ worker, cumulativeAmount: 50_000n }]);
  });

  it('counts a partly paid worker request\'s cost once however often NeedAuth repeats it', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    const worker = '0x1000000000000000000000000000000000000001';
    const sellerPeerId = fakePeerId('seller-pool-repeated-remainder');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 100_000n);
    manager.handleAuthAck(sellerPeerId, { channelId });

    manager.recordDeliveredResponse(sellerPeerId, 'chat-1', { costUsdc: 60_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-1', requiredCumulativeAmount: '60000', currentAcceptedCumulative: '0',
      deposit: '1000000', lastRequestCost: '60000',
    }, mux);
    manager.recordWorkerAttribution(sellerPeerId, 'chat-2', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'chat-2', { costUsdc: 50_000n });
    manager.recordWorkerDelivery(sellerPeerId, 'chat-2', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'chat-2', requiredCumulativeAmount: '110000', currentAcceptedCumulative: '60000',
      deposit: '1000000', lastRequestCost: '50000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_000n);
    // The worker's answer counts toward verified cost, once.
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(110_000n);

    // The seller repeats chat-2's claim, one unit at a time, then asks for far more.
    for (let i = 0; i < 6; i++) {
      const current = manager.getCumulativeAmount(sellerPeerId);
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId: 'chat-2', requiredCumulativeAmount: String(current + 1n), currentAcceptedCumulative: String(current),
        deposit: '1000000', lastRequestCost: '50000',
      }, mux);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = manager.getCumulativeAmount(sellerPeerId);
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId: 'chat-2', requiredCumulativeAmount: '1000000', currentAcceptedCumulative: String(current),
        deposit: '1000000', lastRequestCost: '50000',
      }, mux);
    }
    // Delivered: 60,000 + 50,000, however often it was claimed again.
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(110_000n);
    // The window past it is maxPerRequestUsdc, never another 50,000 per repeat.
    expect(manager.getCumulativeAmount(sellerPeerId)).toBeLessThanOrEqual(110_000n + 100_000n);
  });

  it('handleNeedAuth caps at reserve ceiling', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-cap');
    // Reserve ceiling = 10_000 (initial suggested amount)
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    mux.sentSpendingAuths.length = 0;

    // Seller asks for 500_000 → capped at reserve ceiling (10_000).
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '500000',
      currentAcceptedCumulative: '10000',
      deposit: '1000000',
    }, mux);

    // Should trigger top-up since required > ceiling, then sign
    expect(mux.sentSpendingAuths.length).toBeGreaterThanOrEqual(1);
  });

  it('handleNeedAuth first top-up triggers with 35% of the initial reserve left', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());

    const sellerPeerId = fakePeerId('seller-needauth-threshold-topup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    mux.sentSpendingAuths.length = 0;

    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-8', { costUsdc: 64_999n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-8',
      requiredCumulativeAmount: '64999',
      currentAcceptedCumulative: '0',
      deposit: '100000',
      lastRequestCost: '64999',
    }, mux);

    expect(mux.sentSpendingAuths).toHaveLength(1);
    expect((mux.sentSpendingAuths[0] as Record<string, unknown>).reserveMaxAmount).toBeUndefined();

    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-7', { costUsdc: 1n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-7',
      requiredCumulativeAmount: '65000',
      currentAcceptedCumulative: '64999',
      deposit: '100000',
      lastRequestCost: '1',
    }, mux);

    expect(mux.sentSpendingAuths).toHaveLength(3);
    const reserveTopUp = mux.sentSpendingAuths[2] as Record<string, unknown>;
    expect(reserveTopUp.cumulativeAmount).toBe('65000');
    expect(reserveTopUp.reserveMaxAmount).toBe('200000');
  });

  it('handleNeedAuth later top-ups use $0.50 headroom regardless of lifetime ceiling', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 1_000_000n, maxPerRequestUsdc: 1_000_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());

    const sellerPeerId = fakePeerId('seller-needauth-absolute-topup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    (manager as unknown as { _currentReserveCeiling: Map<string, bigint> })
      ._currentReserveCeiling.set(sellerPeerId, 10_000_000n);
    mux.sentSpendingAuths.length = 0;

    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-6', { costUsdc: 9_499_999n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-6',
      requiredCumulativeAmount: '9499999',
      currentAcceptedCumulative: '0',
      deposit: '10000000',
      lastRequestCost: '9499999',
    }, mux);

    expect(mux.sentSpendingAuths).toHaveLength(1);
    expect((mux.sentSpendingAuths[0] as Record<string, unknown>).reserveMaxAmount).toBeUndefined();

    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-5', { costUsdc: 1n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-5',
      requiredCumulativeAmount: '9500000',
      currentAcceptedCumulative: '9499999',
      deposit: '10000000',
      lastRequestCost: '1',
    }, mux);

    expect(mux.sentSpendingAuths).toHaveLength(3);
    const reserveTopUp = mux.sentSpendingAuths[2] as Record<string, unknown>;
    expect(reserveTopUp.cumulativeAmount).toBe('9500000');
    expect(reserveTopUp.reserveMaxAmount).toBe('11000000');
  });

  it('handleNeedAuth sends spending auth before reserve top-up when the ceiling blocks the required amount', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());

    const sellerPeerId = fakePeerId('seller-needauth-topup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 100_000n, TEST_PRICING);

    manager.recordResponseBytes(sellerPeerId, SAMPLE_INPUT, SAMPLE_OUTPUT);
    mux.sentSpendingAuths.length = 0;

    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '100001',
      currentAcceptedCumulative: '100000',
      deposit: '1000000',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(2);
    const updatedBudget = mux.sentSpendingAuths[0] as Record<string, unknown>;
    const reserveTopUp = mux.sentSpendingAuths[1] as Record<string, unknown>;
    expect(updatedBudget.cumulativeAmount).toBe('100000');
    expect(updatedBudget.reserveMaxAmount).toBeUndefined();
    expect(reserveTopUp.cumulativeAmount).toBe('100000');
    expect(reserveTopUp.reserveMaxAmount).toBe('200000');
  });

  it('handleNeedAuth still sends spending auth first for high-price models that exhaust a small per-request budget', async () => {
    const expensivePricing = { inputUsdPerMillion: 10, outputUsdPerMillion: 100 };

    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 1_000_000n, maxPerRequestUsdc: 500_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();

    const sellerPeerId = fakePeerId('seller-needauth-expensive-topup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, expensivePricing);

    // Simulate a very expensive first response: verified cost jumps close to the
    // reserve ceiling, and the seller asks for just above that ceiling. The buyer
    // must still sign at the current ceiling first, then top up.
    (manager as unknown as { _verifiedCost: Map<string, bigint> })._verifiedCost.set(sellerPeerId, 950_000n);
    mux.sentSpendingAuths.length = 0;

    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-4', { costUsdc: 950_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-4',
      requiredCumulativeAmount: '1100000',
      currentAcceptedCumulative: '950000',
      deposit: '1000000',
      lastRequestCost: '950000',
      inputTokens: '50000',
      freshInputTokens: '50000',
      outputTokens: '4500',
      cachedInputTokens: '0',
    }, mux);

    expect(mux.sentSpendingAuths).toHaveLength(2);
    const spendingFirst = mux.sentSpendingAuths[0] as Record<string, unknown>;
    const reserveSecond = mux.sentSpendingAuths[1] as Record<string, unknown>;
    expect(spendingFirst.cumulativeAmount).toBe('1000000');
    expect(spendingFirst.reserveMaxAmount).toBeUndefined();
    expect(reserveSecond.cumulativeAmount).toBe('1000000');
    expect(reserveSecond.reserveMaxAmount).toBe('2000000');
  });

  it('keeps expensive concurrent NeedAuth waves monotonic under multiple conversations on one channel', async () => {
    const expensivePricing = { inputUsdPerMillion: 10, outputUsdPerMillion: 100 };

    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 1_000_000n, maxPerRequestUsdc: 500_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();

    const sellerPeerId = fakePeerId('seller-concurrent-expensive-conversations');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, expensivePricing);

    (manager as unknown as { _verifiedCost: Map<string, bigint> })._verifiedCost.set(sellerPeerId, 950_000n);
    mux.sentSpendingAuths.length = 0;

    // One paid request per conversation, each with the same cost frame.
    const payload = (requestId: string) => {
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: 950_000n });
      return {
        channelId,
        requestId,
        requiredCumulativeAmount: '1100000',
        currentAcceptedCumulative: '950000',
        deposit: '1000000',
        lastRequestCost: '950000',
        inputTokens: '50000',
        freshInputTokens: '50000',
        outputTokens: '4500',
        cachedInputTokens: '0',
      } as const;
    };

    await Promise.all([
      manager.handleNeedAuth(sellerPeerId, payload('conversation-1'), mux),
      manager.handleNeedAuth(sellerPeerId, payload('conversation-2'), mux),
      manager.handleNeedAuth(sellerPeerId, payload('conversation-3'), mux),
      manager.handleNeedAuth(sellerPeerId, payload('conversation-4'), mux),
      manager.handleNeedAuth(sellerPeerId, payload('conversation-5'), mux),
    ]);

    const cumulatives = mux.sentSpendingAuths
      .map((message) => message as Record<string, unknown>)
      .map((message) => BigInt(message.cumulativeAmount as string));
    const reserveRaises = mux.sentSpendingAuths
      .map((message) => message as Record<string, unknown>)
      .filter((message) => message.reserveMaxAmount != null)
      .map((message) => BigInt(message.reserveMaxAmount as string));

    expect(cumulatives.every((value) => value >= 1_000_000n)).toBe(true);
    expect(reserveRaises.every((value) => value >= 2_000_000n)).toBe(true);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(1_000_000n);
    expect(manager.getReserveCeiling(sellerPeerId)).toBeGreaterThanOrEqual(2_000_000n);
  });

  it('handleNeedAuth allows more after verified cost increases', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-v');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);

    // Record response to increase verified cost
    manager.recordResponseBytes(sellerPeerId, SAMPLE_INPUT, SAMPLE_OUTPUT);
    const verified = manager.getVerifiedCost(sellerPeerId);
    const maxSignable = verified + 100_000n;
    mux.sentSpendingAuths.length = 0;

    // Ask for just under maxSignable
    const requested = maxSignable - 1000n;
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: requested.toString(),
      currentAcceptedCumulative: '10000',
      deposit: '1000000',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const sent = mux.sentSpendingAuths[0] as Record<string, unknown>;
    expect(sent.cumulativeAmount).toBe(requested.toString());
  });

  it('handleNeedAuth ignores stale requests', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-stale');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);
    mux.sentSpendingAuths.length = 0;

    // First, advance cumulative by processing a NeedAuth with a higher amount
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
    }, mux);
    expect(mux.sentSpendingAuths.length).toBe(1);
    mux.sentSpendingAuths.length = 0;

    // Stale: required (30000) < current cumulative (50000), which the seller already accepted
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '30000',
      currentAcceptedCumulative: '50000',
      deposit: '1000000',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(0);
  });

  it('handleNeedAuth does not consume request service mapping for stale auths', async () => {
    const sellerPeerId = fakePeerId('seller-needauth-service');
    const channelId = await manager.authorizeSpending(
      sellerPeerId,
      mux,
      10_000n,
      1_000_000n,
      { inputUsdPerMillion: 0.36, outputUsdPerMillion: 1.65, cachedInputUsdPerMillion: 0.07 },
      {
        defaults: { inputUsdPerMillion: 0.36, outputUsdPerMillion: 1.65, cachedInputUsdPerMillion: 0.07 },
        services: {
          'gpt-5.3-codex-spark': { inputUsdPerMillion: 5, outputUsdPerMillion: 30, cachedInputUsdPerMillion: 1 },
        },
      },
    );
    mux.sentSpendingAuths.length = 0;

    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '1000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
    }, mux);
    expect(mux.sentSpendingAuths.length).toBe(1);
    mux.sentSpendingAuths.length = 0;

    manager.trackRequestService('req-service-pricing', 'gpt-5.3-codex-spark');

    manager.recordDeliveredResponse(sellerPeerId, 'req-service-pricing', { costUsdc: 53_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-service-pricing',
      requiredCumulativeAmount: '500',
      currentAcceptedCumulative: '1000',
      deposit: '1000000',
      lastRequestCost: '53000',
      inputTokens: '10000',
      freshInputTokens: '10000',
      outputTokens: '100',
      cachedInputTokens: '0',
    }, mux);
    expect(mux.sentSpendingAuths.length).toBe(0);

    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'req-service-pricing',
      requiredCumulativeAmount: '53000',
      currentAcceptedCumulative: '1000',
      deposit: '1000000',
      lastRequestCost: '53000',
      inputTokens: '10000',
      freshInputTokens: '10000',
      outputTokens: '100',
      cachedInputTokens: '0',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const sent = mux.sentSpendingAuths[0] as Record<string, unknown>;
    expect(sent.cumulativeAmount).toBe('53000');
  });

  it('handleNeedAuth ignores unknown seller', async () => {
    mux.sentSpendingAuths.length = 0;

    await manager.handleNeedAuth('unknown-seller', {
      channelId: '0x' + '00'.repeat(32),
      requiredCumulativeAmount: '500000',
      currentAcceptedCumulative: '10000',
      deposit: '1000000',
    }, mux);

    expect(mux.sentSpendingAuths.length).toBe(0);
  });

  // ── Reserve top-up ─────────────────────────────────────────────

  it('extendCurrentSpendingAuth sends spending auth before reserve top-up when extending past the current ceiling', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();

    const sellerPeerId = fakePeerId('seller-extend-topup-order');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 100_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId });

    (manager as unknown as { _verifiedCost: Map<string, bigint> })._verifiedCost.set(sellerPeerId, 100_000n);
    mux.sentSpendingAuths.length = 0;
    await manager.extendCurrentSpendingAuth(sellerPeerId, 1n, mux, 100_001n);

    expect(mux.sentSpendingAuths).toHaveLength(2);
    const spendingFirst = mux.sentSpendingAuths[0] as Record<string, unknown>;
    const reserveSecond = mux.sentSpendingAuths[1] as Record<string, unknown>;
    expect(spendingFirst.cumulativeAmount).toBe('100000');
    expect(spendingFirst.reserveMaxAmount).toBeUndefined();
    expect(reserveSecond.cumulativeAmount).toBe('100000');
    expect(reserveSecond.reserveMaxAmount).toBe('200000');
  });

  it('extendCurrentSpendingAuth tops up the reserve when a catch-up signs exactly up to the ceiling', async () => {
    // Signing the target fills the reserve: without a top-up the seller's spend
    // then equals its reserve and it closes the channel as exhausted.
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n, maxPerRequestUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();

    const sellerPeerId = fakePeerId('seller-catch-up-to-ceiling');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 100_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId });
    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-60', { costUsdc: 60_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '60000',
      currentAcceptedCumulative: '0',
      deposit: '100000',
      requestId: 'paid-request-60',
      lastRequestCost: '60000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(60_000n);
    mux.sentSpendingAuths.length = 0;

    await manager.extendCurrentSpendingAuth(sellerPeerId, 50_000n, mux, 100_000n);

    expect(mux.sentSpendingAuths.map((auth) => {
      const { cumulativeAmount, reserveMaxAmount } = auth as Record<string, string | undefined>;
      return { cumulativeAmount, reserveMaxAmount };
    })).toEqual([
      { cumulativeAmount: '100000', reserveMaxAmount: undefined },
      { cumulativeAmount: '100000', reserveMaxAmount: '200000' },
    ]);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(100_000n);
  });

  it('handleNeedAuth signs the confirmed deposit first when a pending top-up would be crossed in one jump', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 250_000n, maxPerRequestUsdc: 150_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());

    const sellerPeerId = fakePeerId('seller-needauth-cross-pending-topup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    const needAuth = async (requestId: string, cost: bigint, required: bigint, accepted: bigint) => {
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: cost });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId,
        requiredCumulativeAmount: required.toString(),
        currentAcceptedCumulative: accepted.toString(),
        deposit: '250000',
        lastRequestCost: cost.toString(),
      }, mux);
    };
    await needAuth('r1', 105_327n, 105_327n, 0n);
    // An early top-up (sent below the contract's settle threshold) is pending.
    await manager.topUpReserve(sellerPeerId, mux);
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(500_000n);
    await needAuth('r2', 49_638n, 154_965n, 105_327n);
    mux.sentSpendingAuths.length = 0;

    // The next delivered cost jumps past the confirmed deposit (250000).
    await needAuth('r3', 99_879n, 254_844n, 154_965n);
    const spendOnly = () => mux.sentSpendingAuths
      .map((a) => a as Record<string, unknown>)
      .filter((a) => a.reserveMaxAmount == null)
      .map((a) => a.cumulativeAmount);
    expect(spendOnly()).toEqual(['250000']);

    // The seller's next prompt signs the rest.
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '254844',
      currentAcceptedCumulative: '250000',
      deposit: '250000',
    }, mux);
    expect(spendOnly()).toEqual(['250000', '254844']);
  });

  /**
   * A channel whose 250000 deposit a pending top-up raises: r1 and r2 are
   * signed, and `crossOldDeposit` sends r3, whose cost crosses the deposit.
   */
  async function channelWithPendingTopUp(name: string) {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 250_000n, maxPerRequestUsdc: 150_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    const sellerPeerId = fakePeerId(name);
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    const needAuth = async (requestId: string, cost: bigint, required: bigint, accepted: bigint) => {
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: cost });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId,
        requiredCumulativeAmount: required.toString(),
        currentAcceptedCumulative: accepted.toString(),
        deposit: '250000',
        lastRequestCost: cost.toString(),
      }, mux);
    };
    await needAuth('r1', 105_327n, 105_327n, 0n);
    await manager.topUpReserve(sellerPeerId, mux);
    await needAuth('r2', 49_638n, 154_965n, 105_327n);
    const crossOldDeposit = async (): Promise<unknown[]> => {
      mux.sentSpendingAuths.length = 0;
      await needAuth('r3', 99_879n, 254_844n, 154_965n);
      return mux.sentSpendingAuths
        .map((a) => a as Record<string, unknown>)
        .filter((a) => a.reserveMaxAmount == null)
        .map((a) => a.cumulativeAmount);
    };
    return { sellerPeerId, channelId, crossOldDeposit };
  }

  it('handleNeedAuth signs up to the deposit on-chain when an earlier top-up landed and a later one is pending', async () => {
    const { channelId, crossOldDeposit } = await channelWithPendingTopUp('seller-needauth-cross-landed-topup');
    // The first top-up (to 500000) lands on-chain, and the seller's catch-up
    // prompt for it came and went before the next request: nothing prompts
    // again. A later top-up the buyer sent is still pending.
    const deposits: string[] = [];
    manager.setChannelDepositReader(async (id) => { deposits.push(id); return 500_000n; });

    expect(await crossOldDeposit()).toEqual(['254844']);
    expect(deposits).toContain(channelId);
  });

  it('handleNeedAuth signs the full amount when every pending top-up has landed, and keeps the landed deposit stored', async () => {
    const { sellerPeerId, channelId, crossOldDeposit } = await channelWithPendingTopUp('seller-needauth-cross-fully-landed-topup');
    // Every top-up the buyer sent is on-chain: the deposit is the ceiling.
    const ceiling = manager.getReserveCeiling(sellerPeerId);
    manager.setChannelDepositReader(async () => ceiling);
    const reconcile = vi.spyOn(manager, 'reconcileReserveAmount');
    // Hold back the next top-up, whose own write would hide what signing stored.
    vi.spyOn(manager, 'topUpReserve').mockResolvedValue(channelId);

    expect(await crossOldDeposit()).toEqual(['254844']);
    // The landed top-up is reconciled before signing, not left pending...
    expect(reconcile).toHaveBeenCalledWith(sellerPeerId, ceiling);
    // ...and signing onto the channel keeps it: the stored deposit is the
    // landed one, not the 250000 confirmed before, and a restart reads it.
    expect(store.getChannel(channelId)!.confirmedReserveAmount).toBe(ceiling.toString());
    expect(store.getChannel(channelId)!.reserveAuthPending).toBe(false);
    const restarted = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 250_000n, maxPerRequestUsdc: 150_000n }),
      store,
    );
    expect(restarted.getReserveCeiling(sellerPeerId)).toBeGreaterThanOrEqual(254_844n);
  });

  it('handleNeedAuth still signs only the confirmed deposit when the read shows the top-up pending', async () => {
    const { crossOldDeposit } = await channelWithPendingTopUp('seller-needauth-cross-unlanded-topup');
    manager.setChannelDepositReader(async () => 250_000n);

    expect(await crossOldDeposit()).toEqual(['250000']);
  });

  /** `channelWithPendingTopUp` for a seller of pool workers, with the deposit the chain shows and r3 answered; `ask` sends r4. */
  async function workerChannelWithPendingTopUp(name: string, topUps: number, onChain: bigint) {
    const { sellerPeerId, channelId, crossOldDeposit } = await channelWithPendingTopUp(name);
    for (let i = 1; i < topUps; i += 1) await manager.topUpReserve(sellerPeerId, mux);
    manager.trackPoolSellerRequest(sellerPeerId, 'r3');
    manager.setChannelDepositReader(async () => onChain);
    await crossOldDeposit();
    let spent = 254_844n;
    const ask = async (requestId: string, deposit: string, accepted = '0', cost = 99_879n): Promise<bigint> => {
      spent += cost;
      manager.trackPoolSellerRequest(sellerPeerId, requestId);
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: cost });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId, requiredCumulativeAmount: spent.toString(), currentAcceptedCumulative: accepted, deposit, lastRequestCost: cost.toString(),
      }, mux);
      return manager.getCumulativeAmount(sellerPeerId);
    };
    return { sellerPeerId, ask };
  }

  it('handleNeedAuth signs no more than the locked deposit for a seller of pool workers when one top-up landed and another is pending', async () => {
    const { sellerPeerId, ask } = await workerChannelWithPendingTopUp('seller-workers-stacked-topups', 2, 500_000n);
    for (const requestId of ['r4', 'r5']) await ask(requestId, '500000');
    expect(manager.getReserveCeiling(sellerPeerId)).toBeGreaterThan(500_000n);
    expect(manager.hasPendingReserveAuth(sellerPeerId)).toBe(true);
    expect(await ask('r6', '500000')).toBe(500_000n);
    expect(await ask('r7', '500000')).toBe(500_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(654_360n);
  });

  it.each([
    ...['', 'lots', '-1', '0x7a120', '1.5', ' 500000 ', '100000'].map((deposit) => [deposit, '250000', 250_000n] as const),
    // The seller can lock the top-up once it holds 85% of the deposit.
    ['9'.repeat(60), '212499', 250_000n], ['9'.repeat(60), '212500', 354_723n], ['500000', '250000', 354_723n],
  ] as const)('handleNeedAuth takes a reported deposit of %j, with %s accepted, from a seller of pool workers only when it can have topped up', async (deposit, accepted, signed) => {
    const { sellerPeerId, ask } = await workerChannelWithPendingTopUp('seller-workers-odd-deposit', 1, 250_000n);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(250_000n);
    expect(await ask('r4', deposit, accepted)).toBe(signed);
    expect(signed).toBeLessThanOrEqual(manager.getReserveCeiling(sellerPeerId));
  });

  /**
   * One worker's answers on a channel with 250000 locked and two top-ups sent, to 500000 and past it; the first has landed.
   * `bill` has the seller bill one, `answer` only delivers it. 400000 is signed and accepted for the first four.
   */
  async function workerChannelWithTwoTopUps(name: string) {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxReserveAmountUsdc: 250_000n, maxPerRequestUsdc: 150_000n }), store);
    manager.setSigner(Wallet.createRandom());
    const worker = '0x1000000000000000000000000000000000000001';
    const sellerPeerId = fakePeerId(name);
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    manager.handleAuthAck(sellerPeerId, { channelId });
    const chain = { shown: 250_000n };
    manager.setChannelDepositReader(async () => chain.shown);
    let spent = 0n;
    const answer = (requestId: string, cost: bigint): void => {
      spent += cost;
      manager.recordWorkerAttribution(sellerPeerId, requestId, worker);
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: cost });
      manager.recordWorkerDelivery(sellerPeerId, requestId, { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
    };
    const bill = async (requestId: string, cost: bigint, deposit: string): Promise<bigint> => {
      const accepted = manager.getCumulativeAmount(sellerPeerId).toString();
      answer(requestId, cost);
      await manager.handleNeedAuth(sellerPeerId, {
        channelId, requestId, requiredCumulativeAmount: spent.toString(), currentAcceptedCumulative: accepted, deposit, lastRequestCost: cost.toString(),
      }, mux);
      return manager.getCumulativeAmount(sellerPeerId);
    };
    await bill('b1', 110_000n, '250000');
    while (manager.getReserveCeiling(sellerPeerId) < 750_000n) await manager.topUpReserve(sellerPeerId, mux);
    // No third one, as when the deposits are too low for it: sending it would record what the chain shows.
    vi.spyOn(manager, 'topUpReserve').mockResolvedValue(undefined);
    for (const [requestId, cost] of [['b2', 110_000n], ['b3', 90_000n], ['b4', 90_000n]] as const) await bill(requestId, cost, '500000');
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(400_000n);
    expect(manager.hasPendingReserveAuth(sellerPeerId)).toBe(true);
    // The seller reported what landed; the buyer's reads were behind until now.
    expect(manager.getActiveSession(sellerPeerId)!.confirmedReserveAmount).toBe('250000');
    chain.shown = 500_000n;
    /** What the seller is sent when the buyer sends its payment again with the top-up. */
    const replayed = async (): Promise<string[]> => {
      mux.sentSpendingAuths.length = 0;
      await manager.resendSpendingAuthOnceStored(manager.getActiveSession(sellerPeerId)!, mux, 500_000n);
      const sent = mux.sentSpendingAuths as SpendingAuthPayload[];
      for (const { metadata, cumulativeAmount } of sent) {
        expect(decodeWorkerTail(metadata)!.reduce((sum, entry) => sum + entry.cumulativeAmount, 0n)).toBeLessThanOrEqual(BigInt(cumulativeAmount));
      }
      return sent.map(({ cumulativeAmount }) => cumulativeAmount);
    };
    return { sellerPeerId, chain, answer, bill, replayed };
  }

  it.each([500_000n, 250_000n])('keeps the payment for the deposit of a landed top-up when the last answer is signed before a close, another is pending and the chain shows %s', async (shown) => {
    const { sellerPeerId, chain, bill, replayed } = await workerChannelWithTwoTopUps('seller-two-topups-close');
    expect(await bill('b5', 150_000n, '500000')).toBe(500_000n);
    chain.shown = shown;
    const { payload } = await manager.signPerRequestAuth(sellerPeerId, {
      requestId: 'b5', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), sellerClaimedCost: 150_000n,
    });
    expect(payload.cumulativeAmount).toBe('500000');
    expect(await replayed()).toEqual(['500000']);
  });

  it.each([
    [500_000n, '500000'], [250_000n, '400000'],
  ])('signUnpaidAnswers signs no more than is locked when one top-up landed, another is pending and the chain shows %s', async (shown, signed) => {
    const { sellerPeerId, chain, answer } = await workerChannelWithTwoTopUps('seller-two-topups-unpaid');
    chain.shown = shown;
    answer('b5', 150_000n);
    expect((await manager.signUnpaidAnswers(sellerPeerId))?.cumulativeAmount).toBe(signed);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(550_000n);
    // What is left of the deposit is signed once a read shows it.
    await manager.reconcileReserveAmount(sellerPeerId, 500_000n);
    expect(manager.capAtLockedDeposit(sellerPeerId, 550_000n)).toBe(500_000n);
  });

  it.each(['250000', ' 500000 '])('handleNeedAuth keeps to the stored deposit when the last bill reports %j', async (deposit) => {
    const { sellerPeerId, chain, bill, replayed } = await workerChannelWithTwoTopUps('seller-two-topups-stale-report');
    await manager.reconcileReserveAmount(sellerPeerId, 500_000n);
    chain.shown = 250_000n;
    expect(await bill('b5', 150_000n, deposit)).toBe(500_000n);
    expect(await replayed()).toEqual(['500000']);
  });

  it.each(['the read for a bill', 'reconciliation'])('keeps the deposit %s showed when the top-up is sent again, and no higher one a seller reports', async (how) => {
    const { sellerPeerId, chain, bill, replayed } = await workerChannelWithTwoTopUps('seller-two-topups-resend');
    const confirmed = () => manager.getActiveSession(sellerPeerId)!.confirmedReserveAmount;
    if (how === 'reconciliation') await manager.reconcileReserveAmount(sellerPeerId, 500_000n);
    expect(await bill('b5', 150_000n, '500000')).toBe(500_000n);
    expect(confirmed()).toBe('500000');
    await manager.resendPendingReserveAuth(sellerPeerId, mux);
    expect(confirmed()).toBe('500000');
    chain.shown = 250_000n;
    const ask = async (accepted: string): Promise<bigint> => {
      await manager.handleNeedAuth(sellerPeerId, {
        channelId: manager.getActiveSession(sellerPeerId)!.sessionId,
        requiredCumulativeAmount: '550000', currentAcceptedCumulative: accepted, deposit: '750000',
      }, mux);
      return manager.getCumulativeAmount(sellerPeerId);
    };
    // 85% of 500000 is what the seller needs for the second top-up.
    expect(await ask('424999')).toBe(500_000n);
    expect(await replayed()).toEqual(['500000']);
    expect(await ask('425000')).toBe(550_000n);
    expect(confirmed()).toBe('500000');
  });

  it('handleNeedAuth signs no more past an outdated deposit until a higher one is known', async () => {
    const { sellerPeerId, chain, bill, replayed } = await workerChannelWithTwoTopUps('seller-two-topups-outdated');
    expect(await bill('b5', 150_000n, '500000')).toBe(500_000n);
    chain.shown = 250_000n;
    expect(await bill('b6', 50_000n, '250000')).toBe(500_000n);
    expect(await replayed()).toEqual(['500000']);
    // The second top-up lands.
    chain.shown = manager.getReserveCeiling(sellerPeerId);
    expect(await bill('b7', 50_000n, chain.shown.toString())).toBe(650_000n);
  });

  it('reconcileReserveAmount keeps a pending top-up when the chain read has not seen it land yet', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 250_000n, maxPerRequestUsdc: 150_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());

    const sellerPeerId = fakePeerId('seller-reconcile-lagging-read');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    const needAuth = async (requestId: string, cost: bigint, required: bigint, accepted: bigint) => {
      manager.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: cost });
      await manager.handleNeedAuth(sellerPeerId, {
        channelId,
        requestId,
        requiredCumulativeAmount: required.toString(),
        currentAcceptedCumulative: accepted.toString(),
        deposit: '250000',
        lastRequestCost: cost.toString(),
      }, mux);
    };
    const spendOnly = () => mux.sentSpendingAuths
      .map((a) => a as Record<string, unknown>)
      .filter((a) => a.reserveMaxAmount == null)
      .map((a) => a.cumulativeAmount);
    await needAuth('r1', 105_327n, 105_327n, 0n);
    await manager.topUpReserve(sellerPeerId, mux);
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(500_000n);

    // A recovery reads the channel from an RPC that has not seen the top-up
    // land: the deposit it reports is the old one.
    await manager.reconcileReserveAmount(sellerPeerId, 250_000n);

    expect(manager.getReserveCeiling(sellerPeerId)).toBe(500_000n);
    expect(manager.hasPendingReserveAuth(sellerPeerId)).toBe(true);
    // Signing goes on past the old deposit once the seller has the top-up.
    await needAuth('r2', 49_638n, 154_965n, 105_327n);
    mux.sentSpendingAuths.length = 0;
    await needAuth('r3', 99_879n, 254_844n, 154_965n);
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '254844',
      currentAcceptedCumulative: '250000',
      deposit: '250000',
    }, mux);
    expect(spendOnly()).toEqual(['250000', '254844']);
  });

  it('reconcileReserveAmount never takes a read below the deposit already confirmed', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 250_000n, maxPerRequestUsdc: 150_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    const sellerPeerId = fakePeerId('seller-reconcile-behind-confirmed');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n);
    await manager.topUpReserve(sellerPeerId, mux);
    // One read sees the top-up land...
    await manager.reconcileReserveAmount(sellerPeerId, 500_000n);
    expect(manager.hasPendingReserveAuth(sellerPeerId)).toBe(false);

    // ...and a later one, from an RPC behind it, still reports the old deposit.
    await manager.reconcileReserveAmount(sellerPeerId, 250_000n);

    expect(manager.getReserveCeiling(sellerPeerId)).toBe(500_000n);
    expect(store.getChannel(channelId)!.confirmedReserveAmount).toBe('500000');
  });

  it('topUpReserve sends new ReserveAuth with increased ceiling', async () => {
    const sellerPeerId = fakePeerId('seller-topup-rsv');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    mux.sentSpendingAuths.length = 0;

    await manager.topUpReserve(sellerPeerId, mux);

    expect(mux.sentSpendingAuths.length).toBe(1);
    const sent = mux.sentSpendingAuths[0] as Record<string, unknown>;
    expect(sent.reserveMaxAmount).toBe('20000000');
    expect(sent.reserveSalt).toBeTypeOf('string');
    expect(sent.reserveDeadline).toBeTypeOf('number');
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(20_000_000n);
  });

  it('sizes reserve top-ups and their trigger to the paid requests in flight, within a bound', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxReserveAmountUsdc: 1_000_000n }), store);
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();
    const sellerPeerId = fakePeerId('seller-load-topup');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    const internals = manager as unknown as {
      _metadata: Map<string, { cumulativeRequestCount: bigint }>;
      _verifiedCost: Map<string, bigint>;
      _cumulativeAmount: Map<string, bigint>;
      _needsTopUp(sellerPeerId: string): boolean;
    };
    // Ten requests served at $0.07 each on average.
    internals._metadata.set(sellerPeerId, { ...internals._metadata.get(sellerPeerId)!, cumulativeRequestCount: 10n });
    internals._verifiedCost.set(sellerPeerId, 700_000n);
    internals._cumulativeAmount.set(sellerPeerId, 400_000n);

    // Idle: $0.60 of headroom left is above the fixed trigger, and one step is enough.
    expect(internals._needsTopUp(sellerPeerId)).toBe(false);

    // 32 requests in flight need 32 x $0.07 x 2 = $4.48: top up now, by that much.
    for (let i = 0; i < 32; i += 1) manager.beginPaidRequest(sellerPeerId);
    expect(internals._needsTopUp(sellerPeerId)).toBe(true);
    mux.sentSpendingAuths.length = 0;
    await manager.topUpReserve(sellerPeerId, mux);
    expect((mux.sentSpendingAuths[0] as Record<string, unknown>).reserveMaxAmount).toBe('5480000');

    // 200 in flight would need $28: capped at ten configured steps.
    for (let i = 0; i < 168; i += 1) manager.beginPaidRequest(sellerPeerId);
    mux.sentSpendingAuths.length = 0;
    await manager.topUpReserve(sellerPeerId, mux);
    expect((mux.sentSpendingAuths[0] as Record<string, unknown>).reserveMaxAmount).toBe('15480000');

    // Once they finish, top-ups return to one configured step.
    for (let i = 0; i < 200; i += 1) manager.endPaidRequest(sellerPeerId);
    mux.sentSpendingAuths.length = 0;
    await manager.topUpReserve(sellerPeerId, mux);
    expect((mux.sentSpendingAuths[0] as Record<string, unknown>).reserveMaxAmount).toBe('16480000');
  });

  it('never authorizes stacked top-ups beyond the deposits left after one still pending on-chain', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxReserveAmountUsdc: 1_000_000n }), store);
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();
    const sellerPeerId = fakePeerId('seller-stacked-topup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId });
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 12_000_000n, reserved: 1_000_000n });
    const internals = manager as unknown as {
      _metadata: Map<string, { cumulativeRequestCount: bigint }>;
      _verifiedCost: Map<string, bigint>;
    };
    internals._metadata.set(sellerPeerId, { ...internals._metadata.get(sellerPeerId)!, cumulativeRequestCount: 10n });
    internals._verifiedCost.set(sellerPeerId, 700_000n);
    for (let i = 0; i < 200; i += 1) manager.beginPaidRequest(sellerPeerId);
    const ceilings = (): string[] => mux.sentSpendingAuths.map((auth) => (auth as Record<string, unknown>).reserveMaxAmount as string);
    mux.sentSpendingAuths.length = 0;

    // $28 needed: capped at ten steps. The seller defers it (below the settle threshold).
    await manager.topUpReserve(sellerPeerId, mux);
    // Still short: only the $2 left after the pending $10 can be added.
    await manager.topUpReserve(sellerPeerId, mux);
    expect(ceilings()).toEqual(['11000000', '13000000']);
    // Nothing left: refuse rather than authorize more than the deposits hold.
    await expect(manager.topUpReserve(sellerPeerId, mux)).rejects.toThrow(/Insufficient buyer deposits/);
    expect(ceilings()).toHaveLength(2);
  });

  it('reconciles a top-up that already landed before budgeting the next, so its funds are not counted twice', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxReserveAmountUsdc: 1_000_000n }), store);
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();
    const sellerPeerId = fakePeerId('seller-landed-topup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId });
    let deposit = 1_000_000n;
    manager.setChannelDepositReader(async () => deposit);
    let available = 12_000_000n;
    vi.spyOn(manager, 'getBalance').mockImplementation(async () => ({ available, reserved: 0n }));
    const internals = manager as unknown as {
      _metadata: Map<string, { cumulativeRequestCount: bigint }>;
      _verifiedCost: Map<string, bigint>;
    };
    internals._metadata.set(sellerPeerId, { ...internals._metadata.get(sellerPeerId)!, cumulativeRequestCount: 10n });
    internals._verifiedCost.set(sellerPeerId, 700_000n);
    for (let i = 0; i < 200; i += 1) manager.beginPaidRequest(sellerPeerId);
    mux.sentSpendingAuths.length = 0;

    await manager.topUpReserve(sellerPeerId, mux);
    // The $10 top-up lands: the chain locks it and the available balance drops,
    // but the seller's acknowledgement has not reached the buyer yet.
    deposit = 11_000_000n;
    available = 2_000_000n;
    await manager.topUpReserve(sellerPeerId, mux);

    expect(mux.sentSpendingAuths.map((auth) => (auth as Record<string, unknown>).reserveMaxAmount)).toEqual(['11000000', '13000000']);
    expect(manager.hasPendingReserveAuth(sellerPeerId)).toBe(true);
  });

  it('runs overlapping top-ups one at a time, so a slow deposit read never moves the ceiling backward', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxReserveAmountUsdc: 1_000_000n }), store);
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();
    const sellerPeerId = fakePeerId('seller-overlap-topup');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId });
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 50_000_000n, reserved: 0n });
    const internals = manager as unknown as {
      _metadata: Map<string, { cumulativeRequestCount: bigint }>;
      _verifiedCost: Map<string, bigint>;
    };
    internals._metadata.set(sellerPeerId, { ...internals._metadata.get(sellerPeerId)!, cumulativeRequestCount: 10n });
    internals._verifiedCost.set(sellerPeerId, 700_000n);
    for (let i = 0; i < 200; i += 1) manager.beginPaidRequest(sellerPeerId);
    await manager.topUpReserve(sellerPeerId, mux); // $11, pending on-chain

    // It lands; the next two top-ups both start before the first deposit read answers.
    let releaseFirstRead!: () => void;
    let reads = 0;
    manager.setChannelDepositReader(() => {
      reads += 1;
      if (reads === 1) return new Promise((resolve) => { releaseFirstRead = () => resolve(11_000_000n); });
      return Promise.resolve(11_000_000n);
    });
    mux.sentSpendingAuths.length = 0;
    const first = manager.topUpReserve(sellerPeerId, mux);
    const second = manager.topUpReserve(sellerPeerId, mux);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The load drains while the slow read is outstanding.
    for (let i = 0; i < 200; i += 1) manager.endPaidRequest(sellerPeerId);
    releaseFirstRead();
    await Promise.all([first, second]);

    const ceilings = mux.sentSpendingAuths.map((auth) => BigInt((auth as Record<string, unknown>).reserveMaxAmount as string));
    expect(ceilings.length).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < ceilings.length; i += 1) expect(ceilings[i]! > ceilings[i - 1]!).toBe(true);
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(ceilings.at(-1));
  });

  function loadedManager(label: string, available: () => bigint) {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxReserveAmountUsdc: 1_000_000n }), store);
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();
    const sellerPeerId = fakePeerId(label);
    vi.spyOn(manager, 'getBalance').mockImplementation(async () => ({ available: available(), reserved: 0n }));
    return { sellerPeerId };
  }

  it('drops top-ups queued behind one that already restored the headroom', async () => {
    const { sellerPeerId } = loadedManager('seller-queued-topups', () => 50_000_000n);
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId });
    const internals = manager as unknown as {
      _metadata: Map<string, { cumulativeRequestCount: bigint }>;
      _verifiedCost: Map<string, bigint>;
      _cumulativeAmount: Map<string, bigint>;
    };
    internals._metadata.set(sellerPeerId, { ...internals._metadata.get(sellerPeerId)!, cumulativeRequestCount: 10n });
    internals._verifiedCost.set(sellerPeerId, 700_000n);
    internals._cumulativeAmount.set(sellerPeerId, 900_000n);
    for (let i = 0; i < 32; i += 1) manager.beginPaidRequest(sellerPeerId);
    mux.sentSpendingAuths.length = 0;

    // Three signing steps each see the low ceiling and ask for a top-up at once.
    await Promise.all([1, 2, 3].map(() => manager.topUpReserve(sellerPeerId, mux)));

    // The first adds $4.48 for the 32 in flight; the others find enough headroom.
    expect(mux.sentSpendingAuths.map((auth) => (auth as Record<string, unknown>).reserveMaxAmount)).toEqual(['5480000']);
  });

  it('reads both the deposit and the balance again when a pending top-up lands between them', async () => {
    let available = 12_000_000n;
    const { sellerPeerId } = loadedManager('seller-snapshot-topup', () => available);
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId });
    const internals = manager as unknown as {
      _metadata: Map<string, { cumulativeRequestCount: bigint }>;
      _verifiedCost: Map<string, bigint>;
    };
    internals._metadata.set(sellerPeerId, { ...internals._metadata.get(sellerPeerId)!, cumulativeRequestCount: 10n });
    internals._verifiedCost.set(sellerPeerId, 700_000n);
    for (let i = 0; i < 200; i += 1) manager.beginPaidRequest(sellerPeerId);
    await manager.topUpReserve(sellerPeerId, mux); // $10 more, pending on-chain
    mux.sentSpendingAuths.length = 0;

    // The deposit read still sees $1; the $10 then lands before the balance read.
    let deposit = 1_000_000n;
    manager.setChannelDepositReader(async () => {
      const seen = deposit;
      deposit = 11_000_000n;
      available = 2_000_000n;
      return seen;
    });
    await manager.topUpReserve(sellerPeerId, mux);

    expect(mux.sentSpendingAuths.map((auth) => (auth as Record<string, unknown>).reserveMaxAmount)).toEqual(['13000000']);
  });

  it('resendReserveAuth replays the original reserve amount after top-up', async () => {
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(
      identity,
      makeConfig(tempDir, { maxReserveAmountUsdc: 100_000n }),
      store,
    );
    manager.setSigner(Wallet.createRandom());
    mux = createMockPaymentMux();

    const sellerPeerId = fakePeerId('seller-replay-rsv');
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 50_000n, TEST_PRICING);
    mux.sentSpendingAuths.length = 0;

    await manager.topUpReserve(sellerPeerId, mux);
    expect((mux.sentSpendingAuths[0] as Record<string, unknown>).reserveMaxAmount).toBe('150000');
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(150_000n);

    mux.sentSpendingAuths.length = 0;
    await manager.resendReserveAuth(sellerPeerId, mux);

    expect(mux.sentSpendingAuths).toHaveLength(1);
    const replay = mux.sentSpendingAuths[0] as Record<string, unknown>;
    expect(replay.reserveMaxAmount).toBe('50000');
    // Replaying the original reserve is used when the channel was not found
    // on-chain, so the unconfirmed top-up ceiling must not survive the replay.
    expect(manager.getReserveCeiling(sellerPeerId)).toBe(50_000n);
  });

  it('resendReserveAuth hashes the exact non-zero metadata it transmits', async () => {
    const sellerPeerId = fakePeerId('seller-replay-meta');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    manager.trackRequestService('replay-meta-request', 'gpt-5');
    manager.recordDeliveredResponse(sellerPeerId, 'replay-meta-request', { costUsdc: 90n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'replay-meta-request',
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '90',
      inputTokens: '10',
      outputTokens: '4',
    }, mux);
    mux.sentSpendingAuths.length = 0;

    await manager.resendReserveAuth(sellerPeerId, mux);

    const replay = mux.sentSpendingAuths[0] as Record<string, string>;
    expect(decodeMetadataTokens(replay.metadata)).toMatchObject({ inputTokens: 10n, outputTokens: 4n });
    expect(replay.metadataHash).toBe(keccak256(replay.metadata));
  });

  it('persists a cooperative-close authorization before returning it', async () => {
    const sellerPeerId = fakePeerId('seller-close-persist');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '50000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
    }, mux);
    const commitAuthorization = vi.fn().mockRejectedValue(new Error('close authorization write failed'));
    Object.assign(store, { commitAuthorization });

    await expect(manager.buildCloseChannelRequest(sellerPeerId))
      .rejects.toThrow('close authorization write failed');
    expect(commitAuthorization).toHaveBeenCalledOnce();
  });

  // parseResponseCost tests removed — method removed (cost flows through NeedAuth now)

  // ── Session persistence ────────────────────────────────────────

  it('session survives store reconstruction', async () => {
    const sellerPeerId = fakePeerId('seller-peer-persist');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 10_000n, TEST_PRICING);
    store.close();

    const checkStore = new ChannelStore(tempDir);
    const session = checkStore.getChannel(channelId);
    expect(session).not.toBeNull();
    expect(session!.peerId).toBe(sellerPeerId);
    expect(session!.role).toBe('buyer');
    expect(session!.authMax).toBe('0');
    checkStore.close();

    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
    manager.setSigner(Wallet.createRandom());

    const mux2 = createMockPaymentMux();
    const secondId = await manager.authorizeSpending(sellerPeerId, mux2, 10_000n, TEST_PRICING);
    expect(secondId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(secondId).not.toBe(channelId);
  });

  // ── recordAndPersistTokens ────────────────────────────────────

  it('recordAndPersistTokens accumulates tokens and persists to channel store', async () => {
    const sellerPeerId = fakePeerId('seller-record-tok');
    await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);

    manager.recordAndPersistTokens(sellerPeerId, 1000, 200);
    manager.recordAndPersistTokens(sellerPeerId, 500, 150);

    // In-memory totals
    const totals = manager.getResponseTokenTotals(sellerPeerId);
    expect(totals.input).toBe(1500);
    expect(totals.output).toBe(350);
    expect(totals.requests).toBe(2);

    // Persisted in channel store
    const channel = store.getActiveChannelByPeer(sellerPeerId, CHANNEL_ROLE.BUYER);
    expect(channel).not.toBeNull();
    expect(channel!.tokensDelivered).toBe('1500');
    expect(channel!.previousConsumption).toBe('350');
    expect(channel!.requestCount).toBe(2);
  });

  it('recordAndPersistTokens no-ops when no active session', () => {
    const sellerPeerId = fakePeerId('seller-no-session');
    manager.recordAndPersistTokens(sellerPeerId, 1000, 200);
    expect(manager.getResponseTokenTotals(sellerPeerId)).toBeNull();
  });

  it('getResponseTokenTotals returns null for unknown peer', () => {
    const totals = manager.getResponseTokenTotals(fakePeerId('unknown'));
    expect(totals).toBeNull();
  });

  it('recordAndPersistTokens survives store reopen', async () => {
    const sellerPeerId = fakePeerId('seller-persist');
    await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);

    manager.recordAndPersistTokens(sellerPeerId, 2000, 800);
    store.close();

    // Reopen store and verify persisted data
    const store2 = new ChannelStore(tempDir);
    const channel = store2.getActiveChannelByPeer(sellerPeerId, CHANNEL_ROLE.BUYER);
    expect(channel).not.toBeNull();
    expect(channel!.tokensDelivered).toBe('2000');
    expect(channel!.previousConsumption).toBe('800');
    expect(channel!.requestCount).toBe(1);
    store2.close();

    // Re-assign store so afterEach cleanup doesn't double-close
    store = new ChannelStore(tempDir);
  });

  it('resendCurrentSpendingAuth stays at zero after restart for reserve-only sessions', async () => {
    const sellerPeerId = fakePeerId('seller-reserve-only');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);
    store.close();

    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
    manager.setSigner(identity.wallet);
    mux = createMockPaymentMux();

    const resentChannelId = await manager.resendCurrentSpendingAuth(sellerPeerId, mux);

    expect(resentChannelId).toBe(channelId);
    expect(mux.sentSpendingAuths).toHaveLength(1);
    expect((mux.sentSpendingAuths[0] as Record<string, unknown>).cumulativeAmount).toBe('0');
  });

  it('re-signs a channel whose persisted service list outgrew the payment frame', async () => {
    const sellerPeerId = fakePeerId('seller-oversized-metadata');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);
    // A channel persisted before the service cap: ~110 services made each
    // SpendingAuth larger than the 64 KiB payment frame.
    store.replaceMetadataServiceTotals(channelId, Array.from({ length: 110 }, (_, i) => ({
      serviceId: getServiceMetadataId(`legacy-model-${i}`),
      cumulativeAmount: BigInt(1_000 + i),
      cumulativeInputTokens: 10n,
      cumulativeCachedInputTokens: 0n,
      cumulativeOutputTokens: 20n,
      cumulativeRequestCount: 1n,
      cumulativeOutputImages: 1n,
      cumulativeVideoGenerations: 0n,
      cumulativeVideoSeconds: 0n,
    })));
    store.close();

    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
    manager.setSigner(identity.wallet);
    mux = createMockPaymentMux();

    expect(await manager.resendCurrentSpendingAuth(sellerPeerId, mux)).toBe(channelId);
    const resent = mux.sentSpendingAuths[0] as SpendingAuthPayload;
    // What the seller's codec does with the frame: it must decode, and the
    // signed hash must match the folded metadata it carries.
    const received = decodeSpendingAuth(encodeSpendingAuth(resent));
    expect(keccak256(received.metadata)).toBe(received.metadataHash);
    const services = decodeMetadataServices(received.metadata);
    expect(services).toHaveLength(MAX_METADATA_SERVICES);
    expect(services.reduce((sum, s) => sum + s.cumulativeRequestCount, 0n)).toBe(110n);
    // The folded list is persisted, so the next restart signs the same metadata.
    expect(store.getMetadataServiceTotals(channelId)).toHaveLength(MAX_METADATA_SERVICES);
  });

  it('caps a close authorization at the given deposit without persisting it', async () => {
    const sellerPeerId = fakePeerId('seller-close-cap');
    const channelId = await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId: (mux.sentSpendingAuths[0] as Record<string, string>).channelId! });
    await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 10_000n },
    );
    const signed = manager.getCumulativeAmount(sellerPeerId);
    const persistedSig = store.getChannel(channelId)!.latestSpendingAuthSig;

    const capped = await manager.buildCloseChannelRequest(sellerPeerId, { maxCumulative: signed - 1n });
    expect(capped.cumulativeAmount).toBe((signed - 1n).toString());
    expect(store.getChannel(channelId)!.latestSpendingAuthSig).toBe(persistedSig);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(signed);

    const uncapped = await manager.buildCloseChannelRequest(sellerPeerId, { maxCumulative: signed + 1n });
    expect(uncapped.cumulativeAmount).toBe(signed.toString());
  });

  it('extendCurrentSpendingAuth raises cumulative for an exhausted active session without changing metadata', async () => {
    const sellerPeerId = fakePeerId('seller-extend-current');
    await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId: (mux.sentSpendingAuths[0] as Record<string, string>).channelId! });

    const { payload } = await manager.signPerRequestAuth(
      sellerPeerId,
      { inputBytes: SAMPLE_INPUT, outputBytes: SAMPLE_OUTPUT, sellerClaimedCost: 10_000n },
    );

    mux.sentSpendingAuths.length = 0;
    const previousMetadata = payload.metadata;
    const previousCumulative = BigInt(payload.cumulativeAmount);

    await manager.extendCurrentSpendingAuth(sellerPeerId, 50_000n, mux);

    expect(mux.sentSpendingAuths).toHaveLength(1);
    const extended = mux.sentSpendingAuths[0] as Record<string, string>;
    expect(BigInt(extended.cumulativeAmount)).toBeGreaterThan(previousCumulative);
    expect(extended.metadata).toBe(previousMetadata);

    const channel = store.getActiveChannelByPeer(sellerPeerId, CHANNEL_ROLE.BUYER);
    expect(channel).not.toBeNull();
    expect(channel!.authMax).toBe(extended.cumulativeAmount);
  });

  it('extendCurrentSpendingAuth reports the newly signed amount as spend', async () => {
    const sellerPeerId = fakePeerId('seller-extend-spend');
    await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);
    manager.handleAuthAck(sellerPeerId, { channelId: (mux.sentSpendingAuths[0] as Record<string, string>).channelId! });
    const before = manager.getCumulativeAmount(sellerPeerId);
    const spendEvents: BuyerSpendEvent[] = [];
    manager.setSpendListener((event) => spendEvents.push(event));

    await manager.extendCurrentSpendingAuth(sellerPeerId, 50_000n, mux, undefined, 'req-extend');

    expect(spendEvents).toHaveLength(1);
    expect(spendEvents[0]).toMatchObject({ sellerPeerId, requestId: 'req-extend', outputTokens: '0' });
    expect(BigInt(spendEvents[0]!.amountUsdc)).toBe(manager.getCumulativeAmount(sellerPeerId) - before);
  });

  it('extendCurrentSpendingAuth advances verifiedCost to unblock a collapsed overdraft window only for a response the buyer received', async () => {
    const sellerPeerId = fakePeerId('seller-extend-stalled');
    const stalledConfig = makeConfig(tempDir, {
      maxPerRequestUsdc: 10_000n,
      maxReserveAmountUsdc: 100_000n,
    });

    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, stalledConfig, store);
    manager.setSigner(identity.wallet);
    mux = createMockPaymentMux();

    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 100_000n, TEST_PRICING);
    const channelId = (mux.sentSpendingAuths[0] as Record<string, string>).channelId!;
    manager.handleAuthAck(sellerPeerId, { channelId });

    // Drive cumulative up to the overdraft cap (verified=0 + maxPerRequest=10_000) without
    // advancing verifiedCost — mirrors the real deadlock where NeedAuth arrived without a
    // cost claim.
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requiredCumulativeAmount: '10000',
      currentAcceptedCumulative: '0',
      deposit: '10000',
    }, mux);

    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(10_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);

    mux.sentSpendingAuths.length = 0;

    // Nothing received: the window stays used up and nothing more is signed.
    expect(await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux)).toBe(channelId);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(0n);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(10_000n);
    expect(mux.sentSpendingAuths).toHaveLength(0);

    // A response the buyer received and priced at 4_000, whose cost frame never arrived.
    manager.recordDeliveredResponse(sellerPeerId, 'received-request', { costUsdc: 4_000n });
    const returnedChannelId = await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux);

    // verifiedCost advances by that response at the buyer's own price (4_000), unblocking the
    // overdraft window so maxSignable becomes verified (4_000) + maxPerRequest (10_000) =
    // 14_000, still under the 100_000 reserve ceiling. The new SpendingAuth is signed at 14_000.
    expect(returnedChannelId).toBe(channelId);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(4_000n);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(14_000n);
    expect(mux.sentSpendingAuths).toHaveLength(1);
    expect((mux.sentSpendingAuths[0] as Record<string, string>).cumulativeAmount).toBe('14000');
  });

  it('credits a worker whose answer a 402 catch-up pays, and refuses its NeedAuth after', async () => {
    const sellerPeerId = fakePeerId('seller-pool-extend');
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir, { maxPerRequestUsdc: 10_000n, maxReserveAmountUsdc: 100_000n }), store);
    manager.setSigner(identity.wallet);
    mux = createMockPaymentMux();
    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 100_000n, TEST_PRICING);
    const channelId = (mux.sentSpendingAuths[0] as Record<string, string>).channelId!;
    manager.handleAuthAck(sellerPeerId, { channelId });
    // The prepaid window is used up before the worker's answer is counted.
    await manager.handleNeedAuth(sellerPeerId, { channelId, requiredCumulativeAmount: '10000', currentAcceptedCumulative: '0', deposit: '10000' }, mux);
    const worker = '0x1000000000000000000000000000000000000001';
    manager.recordWorkerAttribution(sellerPeerId, 'req-pool-402', worker);
    manager.recordDeliveredResponse(sellerPeerId, 'req-pool-402', { costUsdc: 5_000n });
    manager.recordWorkerDelivery(sellerPeerId, 'req-pool-402', { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 100n });
    mux.sentSpendingAuths.length = 0;

    // The seller's 402 asks for everything it served: the reopen counts the answer the buyer
    // received, at what its worker authenticated, and reopens the window by that much.
    await manager.extendCurrentSpendingAuth(sellerPeerId, 1n, mux, 15_000n);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(14_500n);
    const sent = mux.sentSpendingAuths[0] as { metadata: string };
    // Credited at what the worker authenticated (1000 in + 100 out = 4500), not the 5000 recorded.
    expect(decodeWorkerTail(sent.metadata)).toEqual([{ worker, cumulativeAmount: 4_500n }]);
    // Paid by the catch-up: a claim for it now is refused.
    await manager.handleNeedAuth(sellerPeerId, {
      channelId, requestId: 'req-pool-402', requiredCumulativeAmount: '20000', currentAcceptedCumulative: '14500',
      deposit: '1000000', inputTokens: '1000', outputTokens: '100', lastRequestCost: '5000',
    }, mux);
    expect(mux.sentSpendingAuths).toHaveLength(1);
  });

  it('extendCurrentSpendingAuth catches up to an explicit target in a single step within overdraft window', async () => {
    const sellerPeerId = fakePeerId('seller-catchup-target');
    // CLI default-shaped config: the legitimate Open Forge race (56_218 signed,
    // seller spent 85_119) is 28_901 behind — well within the 300_000-USDC
    // CLI-default overdraft window, so we expect a one-hop catch-up.
    const catchupConfig = makeConfig(tempDir, {
      maxPerRequestUsdc: 300_000n,
      maxReserveAmountUsdc: 1_000_000n,
    });
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, catchupConfig, store);
    manager.setSigner(identity.wallet);
    mux = createMockPaymentMux();

    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 1_000_000n, TEST_PRICING);
    const channelId = (mux.sentSpendingAuths[0] as Record<string, string>).channelId!;
    manager.handleAuthAck(sellerPeerId, { channelId });

    // Simulate a session that has already signed cumulative=56_218 via a
    // tolerance-checked NeedAuth (so verifiedCost tracks that amount).
    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-3', { costUsdc: 56_218n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-3',
      requiredCumulativeAmount: '56218',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '56218',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(56_218n);

    mux.sentSpendingAuths.length = 0;

    // Without a target, the advance would only reach 56_218 + 10_000 = 66_218,
    // which the seller would still reject as underfunded (spent=85_119). With
    // the target passed through, the buyer jumps straight to the target in
    // one hop because 85_119 < verifiedCost + maxPerRequestUsdc.
    await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 85_119n);

    expect(mux.sentSpendingAuths).toHaveLength(1);
    const extended = mux.sentSpendingAuths[0] as Record<string, string>;
    expect(BigInt(extended.cumulativeAmount)).toBe(85_119n);
  });

  it('extendCurrentSpendingAuth caps a malicious target at verifiedCost + maxPerRequestUsdc', async () => {
    // Adversarial model: a rogue seller sends a 402 with an inflated
    // requiredCumulativeAmount (claiming fictitious spend) in an attempt
    // to drain the entire reserve in a single signature. The buyer must
    // NOT let that target feed verifiedCost — the cap is the per-request
    // overdraft window beyond what was already signed.
    const sellerPeerId = fakePeerId('seller-malicious-target');
    const tightConfig = makeConfig(tempDir, {
      maxPerRequestUsdc: 10_000n,
      maxReserveAmountUsdc: 1_000_000n,
    });
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, tightConfig, store);
    manager.setSigner(identity.wallet);
    mux = createMockPaymentMux();

    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 1_000_000n, TEST_PRICING);
    const channelId = (mux.sentSpendingAuths[0] as Record<string, string>).channelId!;
    manager.handleAuthAck(sellerPeerId, { channelId });

    // Legitimate progress via NeedAuth: verifiedCost tracks this.
    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-2', { costUsdc: 5_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-2',
      requiredCumulativeAmount: '5000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '5000',
    }, mux);
    expect(manager.getCumulativeAmount(sellerPeerId)).toBe(5_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(5_000n);

    mux.sentSpendingAuths.length = 0;

    // Seller claims via 402 body that it spent the entire 1_000_000 reserve.
    // If the buyer trusted this, it would sign cumulative=1_000_000 and lose
    // the whole channel reservation to an unvalidated claim.
    await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 1_000_000n);

    expect(mux.sentSpendingAuths).toHaveLength(1);
    const extended = mux.sentSpendingAuths[0] as Record<string, string>;
    // Cap: verifiedCost (5_000) + maxPerRequestUsdc (10_000) = 15_000.
    // The malicious 1_000_000 target is ignored beyond that bound.
    expect(BigInt(extended.cumulativeAmount)).toBe(15_000n);
    // And crucially: verifiedCost must NOT have been contaminated by the
    // seller-supplied target — it only advances for responses the buyer
    // received, to reopen a used-up overdraft window.
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(5_000n);
  });

  it('extendCurrentSpendingAuth signs a catch-up one per-request window past verified cost', async () => {
    const sellerPeerId = fakePeerId('seller-parallel-catch-up');
    const tightConfig = makeConfig(tempDir, {
      maxPerRequestUsdc: 10_000n,
      maxReserveAmountUsdc: 1_000_000n,
    });
    store.close();
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, tightConfig, store);
    manager.setSigner(identity.wallet);
    mux = createMockPaymentMux();

    await manager.authorizeSpending(sellerPeerId, mux, 10_000n, 1_000_000n, TEST_PRICING);
    const channelId = (mux.sentSpendingAuths[0] as Record<string, string>).channelId!;
    manager.handleAuthAck(sellerPeerId, { channelId });
    manager.recordDeliveredResponse(sellerPeerId, 'paid-request-1', { costUsdc: 5_000n });
    await manager.handleNeedAuth(sellerPeerId, {
      channelId,
      requestId: 'paid-request-1',
      requiredCumulativeAmount: '5000',
      currentAcceptedCumulative: '0',
      deposit: '1000000',
      lastRequestCost: '5000',
    }, mux);
    mux.sentSpendingAuths.length = 0;

    // An inflated target is capped at verifiedCost + maxPerRequestUsdc.
    await manager.extendCurrentSpendingAuth(sellerPeerId, 10_000n, mux, 1_000_000n);
    expect(mux.sentSpendingAuths).toHaveLength(1);
    expect(BigInt((mux.sentSpendingAuths[0] as Record<string, string>).cumulativeAmount)).toBe(15_000n);
    expect(manager.getVerifiedCost(sellerPeerId)).toBe(5_000n);
  });

  it('recordAndPersistTokens continues from persisted totals after restart', async () => {
    const sellerPeerId = fakePeerId('seller-record-restart');
    await manager.authorizeSpending(sellerPeerId, mux, 50_000n, TEST_PRICING);
    manager.recordAndPersistTokens(sellerPeerId, 1000, 200);
    store.close();

    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, makeConfig(tempDir), store);
    manager.setSigner(identity.wallet);

    manager.recordAndPersistTokens(sellerPeerId, 500, 150);

    const totals = manager.getResponseTokenTotals(sellerPeerId);
    expect(totals).toEqual({
      input: 1500,
      output: 350,
      requests: 2,
    });

    const channel = store.getActiveChannelByPeer(sellerPeerId, CHANNEL_ROLE.BUYER);
    expect(channel).not.toBeNull();
    expect(channel!.tokensDelivered).toBe('1500');
    expect(channel!.previousConsumption).toBe('350');
    expect(channel!.requestCount).toBe(2);
  });
});
