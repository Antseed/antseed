import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { keccak256, Wallet } from 'ethers';
import { SellerPaymentManager, type SellerPaymentConfig } from '../src/payments/seller-payment-manager.js';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from '../src/payments/channel-store.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import type { SpendingAuthPayload } from '../src/types/protocol.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import { CHAIN_CONFIGS } from '../src/payments/chain-config.js';
import {
  encodeMetadata,
  makeChannelsDomain,
  signReserveAuth,
  signSpendingAuth,
  ZERO_METADATA,
  ZERO_METADATA_HASH,
} from '../src/payments/evm/signatures.js';

/**
 * ethers' verifyTypedData recovers the buyer from a signature whose last byte
 * `v` is 0 or 1, but OpenZeppelin's ECDSA, which AntseedChannels recovers with,
 * reverts on it (and on a high `s`). A seller that takes such a signature
 * counts an amount it can never settle, so every path refuses it.
 */

// The local chain's deployed AntseedChannels: no seller facade, so no probe is needed to know the domain.
const { evmChainId: CHAIN_ID, channelsContractAddress: CONTRACT_ADDR } = CHAIN_CONFIGS['base-local'];
const DOMAIN = makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR);
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const ZERO_META = encodeMetadata(ZERO_METADATA);
const ZERO_META_HASH = keccak256(ZERO_META);

function createTestIdentity(): Identity {
  const privateKey = randomBytes(32);
  const wallet = new Wallet('0x' + bytesToHex(privateKey));
  const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
  return { peerId, privateKey, wallet };
}

function createMockPaymentMux(): PaymentMux & { sentAuthAcks: unknown[] } {
  const mux = {
    sentAuthAcks: [] as unknown[],
    sendSpendingAuth() {},
    sendAuthAck(payload: unknown) { mux.sentAuthAcks.push(payload); },
    sendPaymentRequired() {},
    sendNeedAuth() {},
    onSpendingAuth() {},
    onAuthAck() {},
    onPaymentRequired() {},
    onNeedAuth() {},
    handleFrame: vi.fn(),
  };
  return mux as unknown as PaymentMux & { sentAuthAcks: unknown[] };
}

/** The same signature with `v` as 0 or 1: ethers recovers the same signer, the contracts revert. */
function withRawRecoveryByte(signature: string): string {
  const bytes = Buffer.from(signature.slice(2), 'hex');
  bytes[64] = bytes[64]! - 27;
  return `0x${bytes.toString('hex')}`;
}

/** The malleated twin (n - s, the other v): the same signer, refused by OpenZeppelin's ECDSA. */
function withHighS(signature: string): string {
  const bytes = Buffer.from(signature.slice(2), 'hex');
  const s = BigInt(`0x${bytes.subarray(32, 64).toString('hex')}`);
  bytes.set(Buffer.from((SECP256K1_N - s).toString(16).padStart(64, '0'), 'hex'), 32);
  bytes[64] = bytes[64] === 27 ? 28 : 27;
  return `0x${bytes.toString('hex')}`;
}

function makeChannelId(n: number): string {
  return '0x' + n.toString(16).padStart(2, '0').repeat(32);
}

describe('SellerPaymentManager refuses signatures the Channels contract would revert on', () => {
  let tempDir: string;
  let store: ChannelStore;
  let seller: Identity;
  let buyer: Identity;
  let manager: SellerPaymentManager;
  let mux: ReturnType<typeof createMockPaymentMux>;
  const deadline = Math.floor(Date.now() / 1000) + 3600;

  function config(): SellerPaymentConfig {
    return { rpcUrl: 'http://127.0.0.1:8545', channelsContractAddress: CONTRACT_ADDR, chainId: CHAIN_ID, dataDir: tempDir };
  }

  function mockChain(mgr: SellerPaymentManager): void {
    vi.spyOn(mgr.channelsClient, 'reserve').mockResolvedValue('0xreserve-hash');
    vi.spyOn(mgr.channelsClient, 'topUp').mockResolvedValue('0xtopup-hash');
    vi.spyOn(mgr.channelsClient, 'settle').mockResolvedValue('0xsettle-hash');
    vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
    vi.spyOn(mgr.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(8_500n);
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'seller-contract-sig-test-'));
    store = new ChannelStore(tempDir);
    seller = createTestIdentity();
    buyer = createTestIdentity();
    mux = createMockPaymentMux();
    manager = new SellerPaymentManager(seller, config(), store, (peerId) => (peerId === buyer.peerId ? mux : undefined));
    mockChain(manager);
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function reserveAuth(channelId: string, maxAmount: bigint): Promise<SpendingAuthPayload> {
    return {
      channelId,
      cumulativeAmount: '0',
      metadataHash: ZERO_META_HASH,
      metadata: ZERO_META,
      spendingAuthSig: await signReserveAuth(buyer.wallet, DOMAIN, { channelId, maxAmount, deadline: BigInt(deadline) }),
      reserveSalt: channelId,
      reserveMaxAmount: maxAmount.toString(),
      reserveDeadline: deadline,
    };
  }

  async function spendingAuth(channelId: string, cumulativeAmount: bigint, reserveMaxAmount: bigint): Promise<SpendingAuthPayload> {
    return {
      channelId,
      cumulativeAmount: cumulativeAmount.toString(),
      metadataHash: ZERO_META_HASH,
      metadata: ZERO_META,
      spendingAuthSig: await signSpendingAuth(buyer.wallet, DOMAIN, { channelId, cumulativeAmount, metadataHash: ZERO_META_HASH }),
      reserveSalt: channelId,
      reserveMaxAmount: reserveMaxAmount.toString(),
      reserveDeadline: deadline,
    };
  }

  describe('session channels', () => {
    it('refuses an opening ReserveAuth with a raw recovery byte, sending no reserve()', async () => {
      const channelId = makeChannelId(1);
      const opening = await reserveAuth(channelId, 1_000_000n);

      const outcome = await manager.handleSpendingAuth(buyer.peerId, { ...opening, spendingAuthSig: withRawRecoveryByte(opening.spendingAuthSig) }, mux);

      expect(outcome).toBe('rejected');
      expect(manager.channelsClient.reserve).not.toHaveBeenCalled();
      expect(store.getChannel(channelId)).toBeNull();
      // The contract-form signature still opens the channel.
      expect(await manager.handleSpendingAuth(buyer.peerId, opening, mux)).toBe('reserved');
    });

    it('refuses a top-up ReserveAuth with a raw recovery byte', async () => {
      const channelId = makeChannelId(2);
      expect(await manager.handleSpendingAuth(buyer.peerId, await reserveAuth(channelId, 1_000_000n), mux)).toBe('reserved');
      expect(await manager.handleSpendingAuth(buyer.peerId, await spendingAuth(channelId, 900_000n, 1_000_000n), mux)).toBe('accepted');
      const topUp = await reserveAuth(channelId, 2_000_000n);

      const outcome = await manager.handleSpendingAuth(buyer.peerId, { ...topUp, spendingAuthSig: withRawRecoveryByte(topUp.spendingAuthSig) }, mux);

      expect(outcome).toBe('rejected');
      expect(manager.hasPendingTopUp(channelId)).toBe(false);
      expect(manager.channelsClient.topUp).not.toHaveBeenCalled();
    });

    it('refuses to recover an on-chain channel with a SpendingAuth carrying a raw recovery byte', async () => {
      const channelId = makeChannelId(3);
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue({
        buyer: buyer.wallet.address,
        seller: seller.wallet.address,
        deposit: 2_000_000n,
        settled: 500_000n,
        metadataHash: ZERO_METADATA_HASH,
        deadline: BigInt(deadline),
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: 1,
      } as never);
      const auth = await spendingAuth(channelId, 900_000n, 2_000_000n);
      // No reserve fields: the seller holds no channel and recovers it from the chain.
      delete (auth as Partial<SpendingAuthPayload>).reserveSalt;
      delete (auth as Partial<SpendingAuthPayload>).reserveMaxAmount;
      delete (auth as Partial<SpendingAuthPayload>).reserveDeadline;

      const outcome = await manager.handleSpendingAuth(buyer.peerId, { ...auth, spendingAuthSig: withRawRecoveryByte(auth.spendingAuthSig) }, mux);

      expect(outcome).toBe('rejected');
      expect(mux.sentAuthAcks).toEqual([]);
      expect(manager.hasSession(buyer.peerId)).toBe(false);
      expect(manager.getAcceptedCumulative(channelId)).toBe(0n);
      // The contract-form signature recovers it.
      expect(await manager.handleSpendingAuth(buyer.peerId, auth, mux)).toBe('accepted');
      expect(manager.getAcceptedCumulative(channelId)).toBe(900_000n);
    });
  });

  describe('one-off channels', () => {
    const plan = { openingReserveAmount: '800000', requiredCumulativeAmount: '0', requestCost: '800000' };
    const batchPlan = { openingReserveAmount: '1000000', requiredCumulativeAmount: '650000', requestCost: '4200000' };

    async function openOneOff(channelId: string, requestId: string): Promise<void> {
      manager.registerOneOffPlan(buyer.peerId, requestId, plan);
      const opening = await reserveAuth(channelId, 800_000n);
      expect(await manager.handleSpendingAuth(buyer.peerId, { ...opening, oneOffRequestId: requestId }, mux)).toBe('reserved');
      expect(manager.claimOneOffChannel(channelId)).toBe(true);
      manager.markOneOffCreateAccepted(channelId);
    }

    async function batchOpening(channelId: string, requestId: string): Promise<SpendingAuthPayload> {
      const opening = await reserveAuth(channelId, 1_000_000n);
      return {
        ...opening,
        oneOffRequestId: requestId,
        reserveBatch: {
          cumulativeAmount: '650000',
          metadataHash: ZERO_META_HASH,
          metadata: ZERO_META,
          spendingAuthSig: await signSpendingAuth(buyer.wallet, DOMAIN, { channelId, cumulativeAmount: 650_000n, metadataHash: ZERO_META_HASH }),
          maxAmount: '4200000',
          deadline,
          reserveAuthSig: await signReserveAuth(buyer.wallet, DOMAIN, { channelId, maxAmount: 4_200_000n, deadline: BigInt(deadline) }),
        },
      };
    }

    it('refuses an opening ReserveAuth with a raw recovery byte, sending no reserve()', async () => {
      const channelId = makeChannelId(10);
      manager.registerOneOffPlan(buyer.peerId, 'video-1', plan);
      const opening = await reserveAuth(channelId, 800_000n);

      const outcome = await manager.handleSpendingAuth(
        buyer.peerId,
        { ...opening, spendingAuthSig: withRawRecoveryByte(opening.spendingAuthSig), oneOffRequestId: 'video-1' },
        mux,
      );

      expect(outcome).toBe('rejected');
      expect(manager.channelsClient.reserve).not.toHaveBeenCalled();
      expect(manager.isOneOffChannel(channelId)).toBe(false);
    });

    it('refuses a reserve batch whose SpendingAuth has a raw recovery byte', async () => {
      const channelId = makeChannelId(11);
      manager.registerOneOffPlan(buyer.peerId, 'video-2', batchPlan);
      const opening = await batchOpening(channelId, 'video-2');
      const batch = opening.reserveBatch!;

      const outcome = await manager.handleSpendingAuth(
        buyer.peerId,
        { ...opening, reserveBatch: { ...batch, spendingAuthSig: withRawRecoveryByte(batch.spendingAuthSig) } },
        mux,
      );

      expect(outcome).toBe('rejected');
      expect(manager.channelsClient.reserve).not.toHaveBeenCalled();
      expect(manager.isOneOffChannel(channelId)).toBe(false);
    });

    it('refuses a reserve batch whose ReserveAuth has a raw recovery byte', async () => {
      const channelId = makeChannelId(12);
      manager.registerOneOffPlan(buyer.peerId, 'video-3', batchPlan);
      const opening = await batchOpening(channelId, 'video-3');
      const batch = opening.reserveBatch!;

      const outcome = await manager.handleSpendingAuth(
        buyer.peerId,
        { ...opening, reserveBatch: { ...batch, reserveAuthSig: withRawRecoveryByte(batch.reserveAuthSig) } },
        mux,
      );

      expect(outcome).toBe('rejected');
      expect(manager.channelsClient.reserve).not.toHaveBeenCalled();
      // The contract-form batch opens the channel.
      manager.registerOneOffPlan(buyer.peerId, 'video-3', batchPlan);
      expect(await manager.handleSpendingAuth(buyer.peerId, opening, mux)).toBe('reserved');
    });

    it.each([
      ['a raw recovery byte', withRawRecoveryByte],
      ['a high s', withHighS],
    ])('does not count a delivered request paid by a SpendingAuth with %s', async (_label, malleate) => {
      const channelId = makeChannelId(13);
      await openOneOff(channelId, 'video-4');
      manager.recordSpend(channelId, 800_000n);
      const payment = await spendingAuth(channelId, 800_000n, 800_000n);

      const outcome = await manager.handleSpendingAuth(buyer.peerId, { ...payment, spendingAuthSig: malleate(payment.spendingAuthSig) }, mux);

      expect(outcome).toBe('rejected');
      expect(manager.getAcceptedCumulative(channelId)).toBe(0n);
      expect(manager.channelsClient.close).not.toHaveBeenCalled();
      expect(manager.isOneOffChannel(channelId)).toBe(true);
      expect(store.getChannel(channelId)?.latestSpendingAuthSig).toBeNull();

      // The contract-form signature pays it, and the channel closes at that amount.
      expect(await manager.handleSpendingAuth(buyer.peerId, payment, mux)).toBe('accepted');
      expect(manager.channelsClient.close).toHaveBeenCalledOnce();
      expect(vi.mocked(manager.channelsClient.close).mock.calls[0]?.[2]).toBe(800_000n);
    });
  });

  describe('signatures stored before this check', () => {
    function storeChannel(channelId: string, kind: StoredChannel['channelKind'], signature: string): void {
      const now = Date.now();
      store.upsertChannel({
        sessionId: channelId,
        peerId: buyer.peerId,
        role: CHANNEL_ROLE.SELLER,
        ...(kind ? { channelKind: kind } : {}),
        sellerEvmAddr: seller.wallet.address,
        channelsAddress: CONTRACT_ADDR,
        buyerEvmAddr: buyer.wallet.address,
        nonce: 0,
        authMax: '800000',
        previousConsumption: '1000000',
        tokensDelivered: '800000',
        deadline,
        previousSessionId: '',
        requestCount: 1,
        reservedAt: now,
        settledAt: null,
        settledAmount: null,
        status: CHANNEL_STATUS.ACTIVE,
        latestBuyerSig: signature,
        latestSpendingAuthSig: signature,
        latestMetadata: ZERO_META,
        createdAt: now,
        updatedAt: now,
      });
    }

    function restart(): SellerPaymentManager {
      const restarted = new SellerPaymentManager(seller, config(), store);
      mockChain(restarted);
      return restarted;
    }

    const settleParams = (mgr: SellerPaymentManager, id: string) =>
      (mgr as unknown as { _getSettleParams: (id: string) => { amount: bigint; sig: string } })._getSettleParams(id);

    it.each([
      ['a session channel', undefined],
      ['a one-off channel', CHANNEL_KIND.ONE_OFF],
    ] as const)('after a restart does not count a stored SpendingAuth with a raw recovery byte on %s', async (_label, kind) => {
      const channelId = makeChannelId(kind ? 21 : 20);
      const signature = await signSpendingAuth(buyer.wallet, DOMAIN, { channelId, cumulativeAmount: 800_000n, metadataHash: ZERO_META_HASH });
      storeChannel(channelId, kind, withRawRecoveryByte(signature));

      const restarted = restart();

      expect(restarted.getAcceptedCumulative(channelId)).toBe(0n);
      expect(settleParams(restarted, channelId).amount).toBe(0n);
    });

    it('after a restart still counts a stored SpendingAuth in contract form', async () => {
      const channelId = makeChannelId(22);
      const signature = await signSpendingAuth(buyer.wallet, DOMAIN, { channelId, cumulativeAmount: 800_000n, metadataHash: ZERO_META_HASH });
      storeChannel(channelId, undefined, signature);

      const restarted = restart();

      expect(restarted.getAcceptedCumulative(channelId)).toBe(800_000n);
      expect(settleParams(restarted, channelId)).toMatchObject({ amount: 800_000n, sig: signature });
    });
  });
});
