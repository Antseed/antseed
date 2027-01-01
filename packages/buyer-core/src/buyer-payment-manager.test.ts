import { describe, expect, it } from 'vitest';
import { Wallet } from 'ethers';
import { toPeerId } from '@antseed/protocol';
import type { SpendingAuthPayload } from '@antseed/protocol/messages';
import { BuyerPaymentManager } from './buyer-payment-manager.js';
import { CHANNEL_STATUS, type BuyerChannelStore, type StoredChannel } from './channel-store-types.js';
import type { PaymentMux } from './payment-mux.js';

const SELLER = toPeerId('5e'.repeat(20));
const MAX_PER_REQUEST = 1_000_000n;

function memoryChannelStore(): BuyerChannelStore {
  const channels = new Map<string, StoredChannel>();
  return {
    upsertChannel: (channel: StoredChannel) => { channels.set(channel.sessionId, channel); },
    getChannel: (id: string) => channels.get(id) ?? null,
    getActiveChannelByPeerAndBuyer: (peerId: string, role: string, buyer: string) =>
      [...channels.values()].find((c) =>
        c.peerId === peerId && c.role === role && c.buyerEvmAddr === buyer && c.status === CHANNEL_STATUS.ACTIVE) ?? null,
    getActiveChannelsByBuyer: () => [],
    replaceMetadataServiceTotals: () => {},
  } as unknown as BuyerChannelStore;
}

function newPaymentManager(): BuyerPaymentManager {
  const wallet = Wallet.createRandom();
  return new BuyerPaymentManager(
    { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet },
    {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: `0x${'dd'.repeat(20)}`,
      channelsContractAddress: `0x${'cc'.repeat(20)}`,
      usdcAddress: `0x${'ee'.repeat(20)}`,
      identityRegistryAddress: `0x${'ff'.repeat(20)}`,
      chainId: 31337,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: MAX_PER_REQUEST,
      maxReserveAmountUsdc: 10_000_000n,
      dataDir: '/nonexistent',
    },
    memoryChannelStore(),
  );
}

async function sessionSignedUpTo(cumulative: bigint) {
  const manager = newPaymentManager();
  const sent: SpendingAuthPayload[] = [];
  const mux = {
    sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); },
    sendReserveAuth: () => {},
  } as unknown as PaymentMux;

  const channelId = await manager.authorizeSpending(SELLER, mux, 10_000n);
  await manager.handleAuthAck(SELLER, { channelId });
  // The buyer pays a cost claim only for a response it recorded.
  manager.recordDeliveredResponse(SELLER, 'paid-request', { costUsdc: cumulative });
  await manager.handleNeedAuth(SELLER, {
    channelId,
    requiredCumulativeAmount: cumulative.toString(),
    currentAcceptedCumulative: '0',
    deposit: '10000000',
    requestId: 'paid-request',
    lastRequestCost: cumulative.toString(),
  }, mux);
  expect(manager.getCumulativeAmount(SELLER)).toBe(cumulative);
  sent.length = 0;
  return { manager, mux, sent };
}

describe('BuyerPaymentManager session pricing', () => {
  it('prices a padded model name at its own rate, as the seller routes it, not at the defaults', async () => {
    const manager = newPaymentManager();
    const mux = { sendSpendingAuth: () => {}, sendReserveAuth: () => {} } as unknown as PaymentMux;
    const defaults = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
    const own = { inputUsdPerMillion: 3, outputUsdPerMillion: 6 };
    await manager.authorizeSpending(SELLER, mux, 10_000n, undefined, undefined, { defaults, services: { 'example-model': own } });
    expect(manager.getSessionPricing(SELLER, ' example-model ')).toEqual(own);
    expect(manager.getSessionPricing(SELLER, 'example-model')).toEqual(own);
    expect(manager.getSessionPricing(SELLER, 'other-model')).toEqual(defaults);
    expect(manager.getSessionPricing(SELLER, ' ')).toEqual(defaults);
  });
});

describe('BuyerPaymentManager 402 catch-up', () => {
  it('signs exactly the seller-required cumulative, without adding minBudgetPerRequest on top', async () => {
    const { manager, mux, sent } = await sessionSignedUpTo(1_000n);

    await manager.extendCurrentSpendingAuth(SELLER, 500_000n, mux, 4_000n);

    expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['4000']);
    expect(manager.getCumulativeAmount(SELLER)).toBe(4_000n);
  });

  it('caps the seller-required cumulative at verified spend plus maxPerRequestUsdc', async () => {
    const { manager, mux, sent } = await sessionSignedUpTo(1_000n);

    await manager.extendCurrentSpendingAuth(SELLER, 500_000n, mux, 5_000_000n);

    expect(sent.map((auth) => auth.cumulativeAmount)).toEqual([(1_000n + MAX_PER_REQUEST).toString()]);
  });

  it('advances by minBudgetPerRequest when the seller gives no target', async () => {
    const { manager, mux, sent } = await sessionSignedUpTo(1_000n);

    await manager.extendCurrentSpendingAuth(SELLER, 500_000n, mux);

    expect(sent.map((auth) => auth.cumulativeAmount)).toEqual(['501000']);
  });
});

describe('BuyerPaymentManager opening reserve', () => {
  it('reports the opening reserve as pending until the seller acknowledges it', async () => {
    const manager = newPaymentManager();
    const mux = { sendSpendingAuth: () => {}, sendReserveAuth: () => {} } as unknown as PaymentMux;

    expect(manager.isOpeningReservePending(SELLER)).toBe(false);
    const channelId = await manager.authorizeSpending(SELLER, mux, 10_000n);
    expect(manager.isOpeningReservePending(SELLER)).toBe(true);
    await manager.handleAuthAck(SELLER, { channelId });
    expect(manager.isOpeningReservePending(SELLER)).toBe(false);
  });
});
