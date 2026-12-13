import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { expect, vi } from 'vitest';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../../src/payments/buyer-payment-manager.js';
import { ChannelStore } from '../../src/payments/channel-store.js';
import type { PaymentMux } from '../../src/p2p/payment-mux.js';
import { identityFromPrivateKeyHex, type Identity } from '../../src/p2p/identity.js';
import type { NeedAuthPayload, SpendingAuthPayload } from '@antseed/protocol/messages';

/** maxPerRequestUsdc: the most the buyer signs beyond cost it has verified ($0.05). */
export const CLAIMED_COST_WINDOW = 50_000n;
/** maxReserveAmountUsdc: one reserve step ($1.00), large enough that no top-up runs. */
export const CLAIMED_COST_RESERVE = 1_000_000n;
/** The buyer's whole deposit ($10.00). */
export const CLAIMED_COST_DEPOSIT = 10_000_000n;
/** $1 per million tokens: N tokens price to exactly N base units. */
export const CLAIMED_COST_PRICING = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };

export const claimedCostPeerId = (name: string): string =>
  Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);

export function createClaimedCostManager(
  identity: Identity,
  store: ChannelStore,
  dataDir: string,
  overrides: Partial<BuyerPaymentConfig> = {},
): BuyerPaymentManager {
  return new BuyerPaymentManager(identity, {
    rpcUrl: 'http://127.0.0.1:8545',
    depositsContractAddress: '0x' + 'dd'.repeat(20),
    channelsContractAddress: '0x' + 'cc'.repeat(20),
    usdcAddress: '0x' + 'ee'.repeat(20),
    identityRegistryAddress: '0x' + 'ff'.repeat(20),
    chainId: 31337,
    defaultAuthDurationSecs: 3600,
    maxPerRequestUsdc: CLAIMED_COST_WINDOW,
    maxReserveAmountUsdc: CLAIMED_COST_RESERVE,
    dataDir,
    ...overrides,
  }, store);
}

export async function openClaimedCostSession(params: {
  store: ChannelStore;
  dataDir: string;
  sellerPeerId: string;
  mux: PaymentMux;
  sent: SpendingAuthPayload[];
  overrides?: Partial<BuyerPaymentConfig>;
}): Promise<{
  identity: Identity;
  manager: BuyerPaymentManager;
  channelId: string;
  reserve: bigint;
}> {
  const overrides = params.overrides ?? {};
  // The seller asks for a per-request budget of $0.01, or the whole window when it is smaller.
  const window = overrides.maxPerRequestUsdc ?? CLAIMED_COST_WINDOW;
  const minBudget = window < 10_000n ? window : 10_000n;
  const reserve = overrides.maxReserveAmountUsdc ?? CLAIMED_COST_RESERVE;
  // The deposit keeps its ratio to the reserve: $10.00 beside the default $1.00.
  const deposit = reserve * (CLAIMED_COST_DEPOSIT / CLAIMED_COST_RESERVE);
  const identity = identityFromPrivateKeyHex(randomBytes(32).toString('hex'));
  const manager = createClaimedCostManager(identity, params.store, params.dataDir, overrides);
  vi.spyOn(manager, 'getBalance').mockImplementation(async () => ({ available: deposit - reserve, reserved: reserve }));
  manager.setChannelDepositReader(async () => reserve);
  const channelId = await manager.authorizeSpending(
    params.sellerPeerId,
    params.mux,
    minBudget,
    reserve,
    CLAIMED_COST_PRICING,
  );
  expect(channelId).not.toBe('');
  await manager.handleAuthAck(params.sellerPeerId, { channelId });
  params.sent.length = 0;
  return { identity, manager, channelId, reserve };
}

/** The buyer sent a paid request and priced its response at `cost` from the usage in its body. */
export function deliverClaimedCostResponse(
  manager: BuyerPaymentManager,
  sellerPeerId: string,
  requestId: string,
  cost: bigint,
  service = 'example-model',
): void {
  manager.beginPaidRequest(sellerPeerId);
  manager.recordDeliveredResponse(sellerPeerId, requestId, {
    costUsdc: cost,
    service,
    usage: { inputTokens: cost, cachedInputTokens: 0n, outputTokens: 0n },
  });
  manager.endPaidRequest(sellerPeerId, requestId, true);
}

/**
 * The seller's post-response NeedAuth: `cost` for `requestId`, with token
 * fields for `tokens` input tokens and, when given, its unit usage report.
 */
export function sendClaimedCostNeedAuth(params: {
  manager: BuyerPaymentManager;
  sellerPeerId: string;
  channelId: string;
  reserve: bigint;
  mux: PaymentMux;
  requestId: string;
  cost: bigint;
  tokens?: bigint;
  billingUsage?: NeedAuthPayload['billingUsage'];
  requiredCumulative?: bigint;
}): Promise<void> {
  const signed = params.manager.getCumulativeAmount(params.sellerPeerId);
  const tokens = params.tokens ?? params.cost;
  const requiredCumulative = params.requiredCumulative ?? (signed + params.cost);
  return params.manager.handleNeedAuth(params.sellerPeerId, {
    channelId: params.channelId,
    requestId: params.requestId,
    lastRequestCost: params.cost.toString(),
    inputTokens: tokens.toString(),
    freshInputTokens: tokens.toString(),
    cachedInputTokens: '0',
    outputTokens: '0',
    requiredCumulativeAmount: requiredCumulative.toString(),
    currentAcceptedCumulative: signed.toString(),
    deposit: params.reserve.toString(),
    ...(params.billingUsage ? { billingUsage: params.billingUsage } : {}),
  } satisfies NeedAuthPayload, params.mux);
}

export interface BuyerClaimedCostFixture {
  readonly tempDir: string;
  store: ChannelStore;
  manager: BuyerPaymentManager;
  readonly sent: SpendingAuthPayload[];
  readonly mux: PaymentMux;
  sellerPeerId: string;
  channelId: string;
  identity: Identity;
  reserve: bigint;
  createManager(overrides?: Partial<BuyerPaymentConfig>): BuyerPaymentManager;
  newManager(overrides?: Partial<BuyerPaymentConfig>): Promise<void>;
  signed(): bigint;
  deliver(requestId: string, cost: bigint, service?: string): void;
  sellerClaims(
    requestId: string,
    cost: bigint,
    tokens?: bigint,
    billingUsage?: NeedAuthPayload['billingUsage'],
    requiredCumulative?: bigint,
  ): Promise<void>;
  dispose(): void;
}

/**
 * Side-effect-free test fixture factory for claimed-cost and deferred-attribution suites.
 * Callers own `beforeEach`/`afterEach` and call `dispose()` on teardown.
 */
export function createBuyerClaimedCostFixture(
  options: { tempDirPrefix?: string; sellerName?: string } = {},
): BuyerClaimedCostFixture {
  const tempDir = mkdtempSync(join(tmpdir(), options.tempDirPrefix ?? 'buyer-claimed-cost-'));
  const sent: SpendingAuthPayload[] = [];
  const mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;

  const fixture: BuyerClaimedCostFixture = {
    tempDir,
    store: new ChannelStore(tempDir),
    manager: undefined as unknown as BuyerPaymentManager,
    sent,
    mux,
    sellerPeerId: claimedCostPeerId(options.sellerName ?? 'example-seller'),
    channelId: '',
    identity: undefined as unknown as Identity,
    reserve: CLAIMED_COST_RESERVE,
    createManager(overrides: Partial<BuyerPaymentConfig> = {}): BuyerPaymentManager {
      return createClaimedCostManager(fixture.identity, fixture.store, fixture.tempDir, overrides);
    },
    async newManager(overrides: Partial<BuyerPaymentConfig> = {}): Promise<void> {
      const opened = await openClaimedCostSession({
        store: fixture.store,
        dataDir: fixture.tempDir,
        sellerPeerId: fixture.sellerPeerId,
        mux: fixture.mux,
        sent: fixture.sent,
        overrides,
      });
      fixture.identity = opened.identity;
      fixture.manager = opened.manager;
      fixture.channelId = opened.channelId;
      fixture.reserve = opened.reserve;
    },
    signed(): bigint {
      return fixture.manager.getCumulativeAmount(fixture.sellerPeerId);
    },
    deliver(requestId: string, cost: bigint, service = 'example-model'): void {
      deliverClaimedCostResponse(fixture.manager, fixture.sellerPeerId, requestId, cost, service);
    },
    sellerClaims(
      requestId: string,
      cost: bigint,
      tokens: bigint = cost,
      billingUsage?: NeedAuthPayload['billingUsage'],
      requiredCumulative?: bigint,
    ): Promise<void> {
      return sendClaimedCostNeedAuth({
        manager: fixture.manager,
        sellerPeerId: fixture.sellerPeerId,
        channelId: fixture.channelId,
        reserve: fixture.reserve,
        mux: fixture.mux,
        requestId,
        cost,
        tokens,
        billingUsage,
        requiredCumulative,
      });
    },
    dispose(): void {
      fixture.store.close();
      rmSync(fixture.tempDir, { recursive: true, force: true });
    },
  };

  return fixture;
}
