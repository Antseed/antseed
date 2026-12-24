import { afterEach, describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { MeteringStorage } from '../src/metering/storage.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { SellerFreeTierLimiter } from '../src/payments/seller-free-tier-limiter.js';
import { SellerFreeUsageManager, type SellerFreeUsageConfig } from '../src/payments/seller-free-usage-manager.js';
import type { FreeTierStakeResolver } from '../src/payments/free-tier-stake-resolver.js';
import {
  encodeFreeTierDelegationsHeader,
  FREE_TIER_DELEGATION_TYPES,
  freeTierDelegationMessage,
  makeFreeTierDelegationDomain,
} from '../src/payments/free-tier-delegation.js';
import { createSignedFreeUsageOpen } from './helpers/signed-free-usage-open.js';

const buyer = identityFromPrivateKeyHex('22'.repeat(32));
const otherBuyer = identityFromPrivateKeyHex('33'.repeat(32));
const seller = identityFromPrivateKeyHex('11'.repeat(32));
const remoteIp = '192.0.2.10';
const config = {
  rpcUrl: 'http://127.0.0.1:8545',
  freeUsageContractAddress: '0x0165878A594ca255338adfa4d48449f69242Eb8F',
  chainId: 31337,
};

async function signedOpen(saltByte = '44', signer = buyer) {
  return createSignedFreeUsageOpen({
    buyerWallet: signer.wallet,
    sellerAddress: seller.wallet.address,
    chainId: config.chainId,
    freeUsageContractAddress: config.freeUsageContractAddress,
    saltByte,
  });
}

function harness(limiter: SellerFreeTierLimiter | null, overrides: Partial<SellerFreeUsageConfig> = {}) {
  const manager = new SellerFreeUsageManager(seller, { ...config, ...overrides }, limiter);
  const open = vi.spyOn(manager.client, 'open').mockResolvedValue('0xopen');
  const send = vi.fn();
  const mux = new PaymentMux({ send } as unknown as ConstructorParameters<typeof PaymentMux>[0]);
  return { manager, open, send, mux };
}

// handleOpen deliberately queues work and handles failures internally.
async function drainOpenQueue() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(() => vi.restoreAllMocks());

for (const persistent of [false, true]) {
  describe(`free channel admission (${persistent ? 'SQLite' : 'in-memory'})`, () => {
    let storage: MeteringStorage | null = null;
    afterEach(() => { storage?.close(); storage = null; });

    function limiter() {
      storage = persistent ? new MeteringStorage(':memory:') : null;
      return new SellerFreeTierLimiter({ maxRequestsPerAddress: 2, maxRequestsPerIp: 2, windowMs: 1000 }, storage);
    }

    it('blocks an exhausted IP even when the opening buyer has unused quota', async () => {
      const limit = limiter();
      const usage = { buyerPeerId: otherBuyer.peerId, remoteIp, service: 'free-model' };
      limit.consume(usage);
      limit.consume(usage);
      const { manager, open, send, mux } = harness(limit);
      manager.handleOpen(buyer.peerId, await signedOpen(), mux, '::ffff:' + remoteIp);
      await drainOpenQueue();
      expect(open).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      manager.reportUsageRequest(buyer.peerId, mux, { inputTokens: 1, outputTokens: 1 });
      expect(send).not.toHaveBeenCalled();
      expect(limit.check({ buyerPeerId: buyer.peerId, remoteIp }).limitedBy).toBe('ip');
    });

    it('blocks an exhausted address even when it changes IP', async () => {
      const limit = limiter();
      const usage = { buyerPeerId: buyer.peerId, remoteIp, service: 'free-model' };
      limit.consume(usage);
      limit.consume(usage);
      const { manager, open, send, mux } = harness(limit);
      manager.handleOpen(buyer.peerId, await signedOpen(), mux, '192.0.2.11');
      await drainOpenQueue();
      expect(open).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it('allows repeated opens and checks without consuming inference quota', async () => {
      const limit = limiter();
      const input = { buyerPeerId: buyer.peerId, remoteIp };
      const { manager, open, send, mux } = harness(limit);
      for (const salt of ['44', '55', '66']) {
        expect(limit.check(input).allowed).toBe(true);
        manager.handleOpen(buyer.peerId, await signedOpen(salt), mux, remoteIp);
        await drainOpenQueue();
      }
      expect(open).toHaveBeenCalledTimes(3);
      expect(send).toHaveBeenCalledTimes(3);
      expect(limit.consume({ ...input, service: 'free-model' }).allowed).toBe(true);
      expect(limit.consume({ ...input, service: 'free-model' }).allowed).toBe(true);
      expect(limit.consume({ ...input, service: 'free-model' }).allowed).toBe(false);
    });

    it('allows admission again after usage ages out of the sliding window', () => {
      const limit = limiter();
      const input = { buyerPeerId: buyer.peerId, remoteIp, service: 'free-model', nowMs: 1000 };
      limit.consume(input);
      limit.consume(input);
      expect(limit.check({ ...input, nowMs: 2000 }).allowed).toBe(false);
      expect(limit.check({ ...input, nowMs: 2001 }).allowed).toBe(true);
      expect(limit.consume({ ...input, nowMs: 2001 }).allowed).toBe(true);
    });
  });
}

it('fails closed on an admission accounting error', async () => {
  const limit = new SellerFreeTierLimiter({ maxRequestsPerIp: 2 });
  vi.spyOn(limit, 'check').mockImplementation(() => { throw new Error('storage unavailable'); });
  const { manager, open, send, mux } = harness(limit);
  manager.handleOpen(buyer.peerId, await signedOpen(), mux, remoteIp);
  await drainOpenQueue();
  expect(open).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('checks quota when a queued open executes, not when it arrives', async () => {
  const limit = new SellerFreeTierLimiter({ maxRequestsPerIp: 1 });
  const { manager, open, send, mux } = harness(limit);
  let release!: (tx: string) => void;
  open.mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }));
  manager.handleOpen(buyer.peerId, await signedOpen(), mux, remoteIp);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledOnce();
  manager.handleOpen(buyer.peerId, await signedOpen('55'), mux, remoteIp);
  limit.consume({ buyerPeerId: otherBuyer.peerId, remoteIp, service: 'free-model' });
  release('0xopen');
  await drainOpenQueue();
  expect(open).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});

it('preserves unlimited opening when no limiter is configured', async () => {
  const { manager, open, send, mux } = harness(null);
  manager.handleOpen(buyer.peerId, await signedOpen(), mux);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});

it('counts the stake a buyer delegates in its open, before any request carries it', async () => {
  // The only free model is stakers-only, so the buyer is admitted only with stake.
  const limit = new SellerFreeTierLimiter({
    services: { k3: { maxRequestsPerAddress: 10, stakersOnly: true, stakeTiers: [{ minPower: 100, multiplier: 1 }] } },
  });
  limit.setFreeServices(['k3']);
  const staker = Wallet.createRandom();
  const resolve = vi.fn(async (_buyer: string, stakers: string[]) => (stakers.includes(staker.address.toLowerCase())
    ? { stakers, power: 100n * 10n ** 18n, positionIds: [1] }
    : null));
  limit.setStakeResolver({ resolve } as unknown as FreeTierStakeResolver, config.chainId);
  const delegation = { staker: staker.address, buyer: buyer.wallet.address, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
  const signature = await staker.signTypedData(makeFreeTierDelegationDomain(config.chainId), FREE_TIER_DELEGATION_TYPES, freeTierDelegationMessage(delegation));

  const { manager, open, send, mux } = harness(limit);
  manager.handleOpen(buyer.peerId, await signedOpen(), mux, remoteIp);
  await drainOpenQueue();
  expect(open).not.toHaveBeenCalled();

  manager.handleOpen(buyer.peerId, {
    ...(await signedOpen('55')),
    freeTierDelegations: encodeFreeTierDelegationsHeader([{ ...delegation, signature }]),
  }, mux, remoteIp);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});

it('rejects FreeUsageOpen without spending gas when the seller offers no free services', async () => {
  const limit = new SellerFreeTierLimiter({ maxRequestsPerAddress: 20, maxRequestsPerIp: 30 });
  limit.setFreeServices([]);
  const { manager, open, send, mux } = harness(limit);
  manager.handleOpen(buyer.peerId, await signedOpen(), mux, remoteIp);
  await drainOpenQueue();
  expect(open).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('rejects FreeUsageOpen when hasFreeServices callback returns false even without a limiter', async () => {
  const { manager, open, send, mux } = harness(null, { hasFreeServices: () => false });
  manager.handleOpen(buyer.peerId, await signedOpen(), mux, remoteIp);
  await drainOpenQueue();
  expect(open).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('rate-limits repeated FreeUsageOpen attempts per buyer, per IP, and globally before spending gas', async () => {
  const { manager, open, mux } = harness(null, {
    openRateWindowMs: 60_000,
    maxOpensPerBuyerPerWindow: 2,
    maxOpensPerIpPerWindow: 3,
    maxGlobalOpensPerWindow: 4,
  });

  // Same buyer hits per-buyer cap (2)
  for (const salt of ['11', '22', '33']) {
    manager.handleOpen(buyer.peerId, await signedOpen(salt), mux, remoteIp);
    await drainOpenQueue();
  }
  expect(open).toHaveBeenCalledTimes(2);

  // Different buyer on same IP allowed once (IP hits cap 3), then blocked
  manager.handleOpen(otherBuyer.peerId, await signedOpen('44', otherBuyer), mux, remoteIp);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledTimes(3);

  const thirdBuyer = identityFromPrivateKeyHex('44'.repeat(32));
  manager.handleOpen(thirdBuyer.peerId, await signedOpen('55', thirdBuyer), mux, remoteIp);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledTimes(3); // blocked by per-IP cap (3)

  // Different IP allowed once (hits global cap 4), then blocked
  manager.handleOpen(thirdBuyer.peerId, await signedOpen('66', thirdBuyer), mux, '198.51.100.20');
  await drainOpenQueue();
  expect(open).toHaveBeenCalledTimes(4);

  const fourthBuyer = identityFromPrivateKeyHex('55'.repeat(32));
  manager.handleOpen(fourthBuyer.peerId, await signedOpen('77', fourthBuyer), mux, '198.51.100.21');
  await drainOpenQueue();
  expect(open).toHaveBeenCalledTimes(4); // blocked by global cap (4)
});

it('refuses FreeUsageOpen if the last free service disappears while stake resolution is pending', async () => {
  const limit = new SellerFreeTierLimiter({
    services: { k3: { maxRequestsPerAddress: 10, stakersOnly: true, stakeTiers: [{ minPower: 100, multiplier: 1 }] } },
  });
  limit.setFreeServices(['k3']);
  let releaseStake!: () => void;
  const resolve = vi.fn(
    () => new Promise<{ stakers: string[]; power: bigint; positionIds: number[] }>((resolvePromise) => {
      releaseStake = () => resolvePromise({ stakers: [buyer.wallet.address], power: 100n * 10n ** 18n, positionIds: [1] });
    }),
  );
  limit.setStakeResolver({ resolve } as unknown as FreeTierStakeResolver, config.chainId);

  let hasFree = true;
  const { manager, open, send, mux } = harness(limit, { hasFreeServices: () => hasFree });
  manager.handleOpen(buyer.peerId, await signedOpen('71'), mux, remoteIp);
  await drainOpenQueue();
  expect(resolve).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();

  // Final free service goes offline before stake lookup finishes.
  hasFree = false;
  limit.setFreeServices([]);
  releaseStake();
  await drainOpenQueue();
  expect(open).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('rejects blocked buyers without spending gas or consuming shared IP/global open capacity', async () => {
  const blocked = new Set([buyer.peerId]);
  const { manager, open, send, mux } = harness(null, {
    isBuyerBlocked: (peerId) => blocked.has(peerId),
    maxOpensPerBuyerPerWindow: 1,
    maxOpensPerIpPerWindow: 1,
    maxGlobalOpensPerWindow: 1,
  });

  // Blocked buyer attempts open on the shared IP — must not open or consume shared quota.
  manager.handleOpen(buyer.peerId, await signedOpen('81', buyer), mux, remoteIp);
  await drainOpenQueue();
  expect(open).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  // An eligible buyer sharing the exact same IP still gets the single available slot.
  manager.handleOpen(otherBuyer.peerId, await signedOpen('82', otherBuyer), mux, remoteIp);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});

it('stops reporting usage against a superseded channel when its renewal is refused under a full cap', async () => {
  const { manager, open, send, mux } = harness(null, {
    maxOpensPerBuyerPerWindow: 1,
    maxOpensPerIpPerWindow: 1,
    maxGlobalOpensPerWindow: 1,
  });

  // Initial channel opens and is acknowledged.
  manager.handleOpen(buyer.peerId, await signedOpen('91'), mux, remoteIp);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(manager.hasSession(buyer.peerId)).toBe(true);

  // Verified renewal arrives once the buyer replaces its local channel, but hits the open cap.
  manager.handleOpen(buyer.peerId, await signedOpen('92'), mux, remoteIp);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(manager.hasSession(buyer.peerId)).toBe(false);

  // Subsequent served requests must not emit NeedFreeUsageAuth against the superseded channel.
  send.mockClear();
  manager.reportUsageRequest(buyer.peerId, mux, { inputTokens: 100, outputTokens: 20 });
  expect(send).not.toHaveBeenCalled();
});

it('stops reporting usage and retires a free usage channel once its deadline expires', async () => {
  const startMs = Date.now();
  let nowMs = startMs;
  const { manager, open, send, mux } = harness(null, { now: () => nowMs });

  const openPayload = await signedOpen('93');
  manager.handleOpen(buyer.peerId, openPayload, mux, remoteIp);
  await drainOpenQueue();
  expect(open).toHaveBeenCalledOnce();
  expect(manager.hasSession(buyer.peerId)).toBe(true);

  // Advance clock to channel deadline.
  nowMs = openPayload.deadline * 1000;
  expect(manager.hasSession(buyer.peerId)).toBe(false);
  send.mockClear();
  manager.reportUsageRequest(buyer.peerId, mux, { inputTokens: 50, outputTokens: 10 });
  expect(send).not.toHaveBeenCalled();
});
