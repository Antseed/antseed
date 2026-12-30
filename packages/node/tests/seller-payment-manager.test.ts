import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { DEFAULT_CLOSE_IDLE_MS, SellerPaymentManager, CHANNEL_ENDED_RETRY_BATCH, CHANNEL_ENDED_RETRY_MAX_MS, CHANNEL_ENDED_RETRY_MIN_MS, LANDED_TOP_UP_RECHECK_MS, RESERVE_VISIBILITY_GRACE_MS, TIMED_OUT_CLOSE_RETRY_INTERVAL_MS, type ReserveFailure, type SellerPaymentConfig } from '../src/payments/seller-payment-manager.js';
import { ChannelsClient } from '../src/payments/evm/channels-client.js';
import { CHAIN_CONFIGS } from '../src/payments/chain-config.js';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS } from '../src/payments/channel-store.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import type { SpendingAuthPayload } from '../src/types/protocol.js';
import { bytesToHex } from '../src/utils/hex.js';
import { toPeerId } from '../src/types/peer.js';
import { AbiCoder, AbstractProvider, id, keccak256, Wallet } from 'ethers';
import { AntseedNode } from '../src/node.js';
import { stubWalletRpc } from './helpers/stub-wallet-rpc.js';
import { appendWorkerTail } from '@antseed/protocol/worker-attribution';
import { signSpendingAuth, signReserveAuth, makeChannelsDomain, computeMetadataHash, encodeMetadata, ZERO_METADATA, ZERO_METADATA_HASH } from '../src/payments/evm/signatures.js';
import type { SpendingAuthMessage, ReserveAuthMessage, SpendingAuthMetadata } from '../src/payments/evm/signatures.js';

// The local chain's deployed AntseedChannels: no seller facade, so no probe is needed to know the domain.
const { evmChainId: CHAIN_ID, channelsContractAddress: CONTRACT_ADDR } = CHAIN_CONFIGS['base-local'];

function createTestIdentity(): Identity {
  const privateKey = randomBytes(32);
  const wallet = new Wallet('0x' + bytesToHex(privateKey));
  const peerId = toPeerId(wallet.address.slice(2).toLowerCase());
  return { peerId, privateKey, wallet };
}

function createMockPaymentMux(): PaymentMux & {
  sentAuthAcks: unknown[];
  sentNeedAuths: unknown[];
} {
  const mux = {
    sentAuthAcks: [] as unknown[],
    sentNeedAuths: [] as unknown[],
    sendSpendingAuth() {},
    sendAuthAck(payload: unknown) { mux.sentAuthAcks.push(payload); },
    sendPaymentRequired() {},
    sendNeedAuth(payload: unknown) { mux.sentNeedAuths.push(payload); },
    onSpendingAuth() {},
    onAuthAck() {},
    onPaymentRequired() {},
    onNeedAuth() {},
    handleFrame: vi.fn(),
  };
  return mux as unknown as PaymentMux & {
    sentAuthAcks: unknown[];
    sentNeedAuths: unknown[];
  };
}

/** Build a valid SpendingAuth payload signed by the buyer's EVM wallet with dual sigs. */
async function buildSpendingAuth(
  buyerIdentity: Identity,
  _sellerIdentity: Identity,
  channelId: string,
  opts: {
    cumulativeAmount?: bigint;
    cumulativeInputTokens?: bigint;
    cumulativeOutputTokens?: bigint;
    salt?: string;
    deadline?: number;
    reserveMaxAmount?: string;
    isReserve?: boolean;
  } = {},
): Promise<SpendingAuthPayload> {
  const cumulativeAmount = opts.isReserve ? 0n : (opts.cumulativeAmount ?? 1_000_000n);
  const cumulativeInputTokens = opts.cumulativeInputTokens ?? 0n;
  const cumulativeOutputTokens = opts.cumulativeOutputTokens ?? 0n;
  const salt = opts.salt ?? '0x' + '01'.repeat(32);
  const deadline = opts.deadline ?? Math.floor(Date.now() / 1000) + 3600;

  const meta: SpendingAuthMetadata = {
    cumulativeInputTokens,
    cumulativeOutputTokens,
    cumulativeRequestCount: 0n,
  };
  const metadataHashHex = computeMetadataHash(meta);
  const encodedMetadata = encodeMetadata(meta);

  const buyerWallet = buyerIdentity.wallet;
  const sessionsDomain = makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR);
  const reserveMaxAmount = BigInt(opts.reserveMaxAmount ?? '10000000');

  // First auth (reserve) uses ReserveAuth; subsequent uses SpendingAuth
  const isReserve = opts.isReserve ?? false;
  let spendingAuthSig: string;
  if (isReserve) {
    const reserveMsg: ReserveAuthMessage = { channelId, maxAmount: reserveMaxAmount, deadline: BigInt(deadline) };
    spendingAuthSig = await signReserveAuth(buyerWallet, sessionsDomain, reserveMsg);
  } else {
    const metadataMsg: SpendingAuthMessage = { channelId, cumulativeAmount, metadataHash: metadataHashHex };
    spendingAuthSig = await signSpendingAuth(buyerWallet, sessionsDomain, metadataMsg);
  }

  return {
    channelId,
    cumulativeAmount: cumulativeAmount.toString(),
    metadataHash: metadataHashHex,
    metadata: encodedMetadata,
    spendingAuthSig,
    reserveSalt: salt,
    reserveMaxAmount: reserveMaxAmount.toString(),
    reserveDeadline: deadline,
  };
}

function makeChannelId(n: number): string {
  return '0x' + n.toString(16).padStart(2, '0').repeat(32);
}

/** A stored signature placeholder in the form the Channels contract accepts (low s, v 27); `r` tells them apart. */
function storedSig(rByte: string): string {
  return '0x' + rByte.repeat(32) + '11'.repeat(32) + '1b';
}

function makeOnChainChannel(buyer: Identity, seller: Identity, overrides: Record<string, unknown> = {}) {
  return {
    buyer: buyer.wallet.address,
    seller: seller.wallet.address,
    deposit: 2_000_000n,
    settled: 500_000n,
    metadataHash: ZERO_METADATA_HASH,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    settledAt: 0n,
    closeRequestedAt: 0n,
    status: 1,
    ...overrides,
  };
}

function makeInFlightTxLimitError(): Error & { error: { code: number; message: string }; code: string } {
  return Object.assign(new Error('could not coalesce error'), {
    error: {
      code: -32000,
      message: 'in-flight transaction limit reached for delegated accounts',
    },
    code: 'UNKNOWN_ERROR',
  });
}

describe('SellerPaymentManager', () => {
  let tempDir: string;
  let store: ChannelStore;
  let sellerIdentity: Identity;
  let buyerIdentity: Identity;
  let manager: SellerPaymentManager;
  let mux: ReturnType<typeof createMockPaymentMux>;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'seller-pm-test-'));
    store = new ChannelStore(tempDir);
    sellerIdentity = createTestIdentity();
    buyerIdentity = createTestIdentity();

    const config: SellerPaymentConfig = {
      rpcUrl: 'http://127.0.0.1:8545',
      channelsContractAddress: CONTRACT_ADDR,
      chainId: CHAIN_ID,
      dataDir: tempDir,
    };
    // The node's live payment connection for the buyer: `mux`, created below.
    manager = new SellerPaymentManager(sellerIdentity, config, store, (peerId) => (peerId === buyerIdentity.peerId ? mux : undefined));

    vi.spyOn(manager.channelsClient, 'reserve').mockResolvedValue('0xreserve-hash');
    vi.spyOn(manager.channelsClient, 'settle').mockResolvedValue('0xsettle-hash');
    vi.spyOn(manager.channelsClient, 'close').mockResolvedValue('0xclose-hash');
    vi.spyOn(manager.channelsClient, 'requestClose').mockResolvedValue('0xrequesttimeout-hash');
    vi.spyOn(manager.channelsClient, 'withdraw').mockResolvedValue('0xwithdraw-hash');
    vi.spyOn(manager.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(8_500n);

    mux = createMockPaymentMux();
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('test_handleSpendingAuth_firstSign: calls reserve, sends AuthAck', async () => {
    const channelId = makeChannelId(1);

    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });

    await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    expect(manager.channelsClient.reserve).toHaveBeenCalledOnce();
    expect(mux.sentAuthAcks.length).toBe(1);
    const ack = mux.sentAuthAcks[0] as Record<string, unknown>;
    expect(ack.channelId).toBe(channelId);

    const session = store.getChannel(channelId);
    expect(session).not.toBeNull();
    expect(session!.role).toBe('seller');
    expect(session!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(session!.latestBuyerSig).toBe(payload.spendingAuthSig);
    expect(session!.latestSpendingAuthSig).toBeNull();
    expect(session!.channelsAddress).toBe(CONTRACT_ADDR);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
  });

  it('waits for final spending authorization during drain, but respects the deadline', async () => {
    const channelId = makeChannelId(72);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);
    manager.recordSpend(channelId, 100n);
    let drained = false;
    const draining = manager.drainPendingPayments(1000).then(() => { drained = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(drained).toBe(false);
    const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 100n });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
    await draining;
    expect(drained).toBe(true);
    manager.recordSpend(channelId, 1n);
    await manager.drainPendingPayments(5);
    expect(manager.getCumulativeSpend(channelId)).toBe(101n);
  });

  it('does not wait during drain for a buyer that is gone, and gives a silent one only the catch-up time', async () => {
    const channelId = makeChannelId(73);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);
    manager.recordSpend(channelId, 100n);
    vi.useFakeTimers();
    try {
      await manager.drainPendingPayments(60_000, () => false);

      let drained = false;
      const draining = manager.drainPendingPayments(60_000, () => true).then(() => { drained = true; });
      await vi.advanceTimersByTimeAsync(4_900);
      expect(drained).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(drained).toBe(true);
      await draining;
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits briefly during drain for an auth parked behind a mining top-up, also when its buyer has left', async () => {
    const channelId = makeChannelId(76);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    vi.useFakeTimers();
    try {
      (manager as any)._overCeilingAuths.set(channelId, new Set([new Promise<void>(() => {})]));
      let gaveUp = false;
      const stuck = manager.drainPendingPayments(60_000, () => false).then(() => { gaveUp = true; });
      await vi.advanceTimersByTimeAsync(4_900);
      expect(gaveUp).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(gaveUp).toBe(true);
      await stuck;
    } finally {
      vi.useRealTimers();
    }

    let land!: () => void;
    (manager as any)._overCeilingAuths.set(channelId, new Set([new Promise<void>((resolve) => { land = resolve; })
      .finally(() => (manager as any)._overCeilingAuths.delete(channelId))]));
    let drained = false;
    const draining = manager.drainPendingPayments(10_000, () => false).then(() => { drained = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(drained).toBe(false);
    land();
    await draining;
    expect(drained).toBe(true);
  });

  it('rejects a new channel reserve once draining, but still accepts auths on open channels', async () => {
    const openChannel = makeChannelId(74);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, openChannel, { isReserve: true }), mux);
    manager.recordSpend(openChannel, 50n);
    manager.beginDrain();

    const otherBuyer = createTestIdentity();
    const newChannel = makeChannelId(75);
    const reserve = await buildSpendingAuth(otherBuyer, sellerIdentity, newChannel, { isReserve: true });
    expect(await manager.handleSpendingAuth(otherBuyer.peerId, reserve, mux)).toBe('rejected');
    expect(manager.channelsClient.reserve).toHaveBeenCalledOnce();

    const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, openChannel, { cumulativeAmount: 50n });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
    expect(manager.getAcceptedCumulative(openChannel)).toBe(50n);
  });

  it('sends no reserve again once draining, when the first try was not taken', async () => {
    vi.mocked(manager.channelsClient.reserve).mockRejectedValue(makeInFlightTxLimitError());
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, makeChannelId(77), { isReserve: true });
    vi.useFakeTimers();
    try {
      const outcome = manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);
      await vi.waitFor(() => expect(manager.channelsClient.reserve).toHaveBeenCalledOnce());
      manager.beginDrain();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await outcome).toBe('rejected');
      expect(manager.channelsClient.reserve).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the channel of a reserve already sent when draining began', async () => {
    let land!: (hash: string) => void;
    vi.mocked(manager.channelsClient.reserve).mockImplementation(() => new Promise((resolve) => { land = resolve; }));
    const channelId = makeChannelId(78);
    const outcome = manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    await vi.waitFor(() => expect(manager.channelsClient.reserve).toHaveBeenCalledOnce());
    manager.beginDrain();
    land('0xreserve-hash');
    expect(await outcome).toBe('reserved');
    expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.ACTIVE);
  });

  it.each([
    ['session', 'the gas estimate'],
    ['one-off', 'the gas estimate'],
    ['session', "the wallet's own fee read, after ours failed"],
    ['one-off', "the wallet's own fee read, after ours failed"],
  ])('sends no %s reserve that still waits for %s when the stop begins, while a stream keeps the seller running', async (kind, waitsFor) => {
    const failures: ReserveFailure[] = [];
    (manager as any)._config.onReserveFailed = (failure: ReserveFailure) => failures.push(failure);
    const client = manager.channelsClient;
    vi.mocked(client.reserve).mockRestore();
    vi.mocked(client.close).mockRestore();

    let release: (() => void) | undefined;
    const held = () => new Promise<void>((resolve) => { release = resolve; });
    let blockReads = 0;
    const sent = stubWalletRpc(client, async (method) => {
      if (waitsFor === 'the gas estimate') {
        if (method === 'eth_estimateGas' && !release) await held();
        return;
      }
      if (method !== 'eth_getBlockByNumber') return;
      blockReads += 1;
      if (blockReads === 1) {
        // Longer than ethers keeps an answer, so the wallet reads again.
        await new Promise((resolve) => setTimeout(resolve, 300));
        throw new Error('RPC unavailable');
      }
      if (blockReads === 2) await held();
    });

    const channelId = makeChannelId(80);
    const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true, salt: channelId, reserveMaxAmount: '800000' });
    if (kind === 'one-off') manager.registerOneOffPlan(buyerIdentity.peerId, 'video-1', { openingReserveAmount: '800000', requiredCumulativeAmount: '0', requestCost: '800000' });
    const outcome = manager.handleSpendingAuth(buyerIdentity.peerId, kind === 'one-off' ? { ...auth, oneOffRequestId: 'video-1' } : auth, mux);
    await vi.waitFor(() => expect(release).toBeDefined());

    let finishStream!: (completed: boolean) => void;
    const node = new AntseedNode({ role: 'seller' });
    Object.assign(node, { _started: true, _sellerPaymentManager: manager, _sellerHandler: { drain: () => new Promise((resolve) => { finishStream = resolve; }), clearMetadataRefreshTimer() {} } });
    const stopping = node.stop();
    await vi.waitFor(() => expect(finishStream).toBeDefined());
    release!();

    expect(await outcome).toBe('rejected');
    expect(sent).toEqual([]);
    expect(store.getChannel(channelId)).toBeNull();
    expect(failures).toEqual([]);
    // The wallet is free for the close of another channel, on the nonce the reserve did not use.
    await client.close(sellerIdentity.wallet, makeChannelId(81), 1n, '0x', '0x');
    expect(sent.map((tx) => [tx.nonce, tx.data.slice(0, 10)])).toEqual([[7, id('close(bytes32,uint128,bytes,bytes)').slice(0, 10)]]);
    finishStream(true);
    await stopping;
  });

  it('does not wait during drain for the receipt of a reserve that earned nothing', async () => {
    vi.mocked(manager.channelsClient.reserve).mockImplementation(() => new Promise(() => {}));
    void manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, makeChannelId(79), { isReserve: true }), mux);
    await vi.waitFor(() => expect(manager.channelsClient.reserve).toHaveBeenCalledOnce());
    let drained = false;
    void manager.drainPendingPayments(60_000).then(() => { drained = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(drained).toBe(true);
  });

  it('reports a reserve that fails on-chain through onReserveFailed', async () => {
    const failures: ReserveFailure[] = [];
    const reporting = new SellerPaymentManager(sellerIdentity, {
      rpcUrl: 'http://127.0.0.1:8545',
      channelsContractAddress: CONTRACT_ADDR,
      chainId: CHAIN_ID,
      dataDir: tempDir,
      onReserveFailed: (failure) => failures.push(failure),
    }, store, () => mux);
    vi.spyOn(reporting.channelsClient, 'reserve').mockRejectedValue(
      new Error('request timeout at https://rpc.example/v2/example-key'),
    );
    const channelId = makeChannelId(7);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });

    expect(await reporting.handleSpendingAuth(buyerIdentity.peerId, payload, mux)).toBe('rejected');

    expect(failures).toEqual([{ buyerPeerId: buyerIdentity.peerId, channelId, error: expect.stringContaining('request timeout') }]);
    expect(failures[0]?.error).not.toContain('example-key');
    expect(mux.sentAuthAcks).toEqual([]);
  });

  it('retries overlapping initial reserves after delegated account transaction backpressure', async () => {
    vi.useFakeTimers();
    try {
      const otherBuyer = createTestIdentity();
      const channelId = makeChannelId(123);
      const otherChannelId = makeChannelId(124);
      const [payload, otherPayload] = await Promise.all([
        buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }),
        buildSpendingAuth(otherBuyer, sellerIdentity, otherChannelId, { isReserve: true }),
      ]);
      const attemptsByBuyer = new Map<string, number>();
      vi.mocked(manager.channelsClient.reserve).mockImplementation(async (_signer, buyerAddress) => {
        const attempts = (attemptsByBuyer.get(buyerAddress) ?? 0) + 1;
        attemptsByBuyer.set(buyerAddress, attempts);
        if (attempts === 1) throw makeInFlightTxLimitError();
        return '0xreserve-hash';
      });

      const resultsPromise = Promise.all([
        manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux),
        manager.handleSpendingAuth(otherBuyer.peerId, otherPayload, mux),
      ]);
      await vi.waitFor(() => expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(2));
      expect(mux.sentAuthAcks).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(250);
      await expect(resultsPromise).resolves.toEqual(['reserved', 'reserved']);

      expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(4);
      expect(mux.sentAuthAcks).toHaveLength(2);
      expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.ACTIVE);
      expect(store.getChannel(otherChannelId)?.status).toBe(CHANNEL_STATUS.ACTIVE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects an initial reserve after transaction backpressure retries are exhausted', async () => {
    vi.useFakeTimers();
    try {
      const channelId = makeChannelId(125);
      const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
      vi.mocked(manager.channelsClient.reserve).mockRejectedValue(makeInFlightTxLimitError());

      const resultPromise = manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);
      await vi.waitFor(() => expect(manager.channelsClient.reserve).toHaveBeenCalledOnce());
      await vi.runAllTimersAsync();

      await expect(resultPromise).resolves.toBe('rejected');
      expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(6);
      expect(mux.sentAuthAcks).toHaveLength(0);
      expect(store.getChannel(channelId)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a permanent initial reserve failure', async () => {
    const channelId = makeChannelId(124);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    vi.mocked(manager.channelsClient.reserve).mockRejectedValueOnce(new Error('execution reverted: InsufficientBalance'));

    await expect(manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux)).resolves.toBe('rejected');

    expect(manager.channelsClient.reserve).toHaveBeenCalledOnce();
    expect(mux.sentAuthAcks).toHaveLength(0);
    expect(store.getChannel(channelId)).toBeNull();
  });

  it('closes a prior signed channel before reserving a replacement channel', async () => {
    const priorChannelId = makeChannelId(110);
    const replacementChannelId = makeChannelId(111);

    const priorReserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, priorChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, priorReserve, mux);
    const priorAuth = await buildSpendingAuth(buyerIdentity, sellerIdentity, priorChannelId, {
      cumulativeAmount: 200_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, priorAuth, mux);

    vi.mocked(manager.channelsClient.close)
      .mockRejectedValueOnce(new Error('temporary RPC failure'))
      .mockResolvedValue('0xclose-hash');
    manager.onBuyerDisconnect(buyerIdentity.peerId);
    await vi.waitFor(() => {
      expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    });

    // The seller retains the durable active record after a close submission
    // failure while the buyer loses its local channel ID and presents a fresh
    // ReserveAuth.
    expect(store.getChannel(priorChannelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    vi.mocked(manager.channelsClient.close).mockClear();

    const replacement = await buildSpendingAuth(buyerIdentity, sellerIdentity, replacementChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, replacement, mux);

    expect(result).toBe('reserved');
    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    expect(manager.channelsClient.close).toHaveBeenCalledWith(
      expect.anything(),
      priorChannelId,
      200_000n,
      priorAuth.metadata,
      priorAuth.spendingAuthSig,
    );
    expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(2);
    expect(store.getChannel(priorChannelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(store.getChannel(replacementChannelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
  });

  it('shares an in-flight disconnect close and preserves the replacement session', async () => {
    const priorChannelId = makeChannelId(116);
    const replacementChannelId = makeChannelId(117);

    const priorReserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, priorChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, priorReserve, mux);
    const priorAuth = await buildSpendingAuth(buyerIdentity, sellerIdentity, priorChannelId, {
      cumulativeAmount: 200_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, priorAuth, mux);

    let resolveClose!: (value: string) => void;
    const closePromise = new Promise<string>((resolve) => { resolveClose = resolve; });
    vi.mocked(manager.channelsClient.close).mockReturnValue(closePromise);

    manager.onBuyerDisconnect(buyerIdentity.peerId);
    await vi.waitFor(() => {
      expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    });

    const replacement = await buildSpendingAuth(buyerIdentity, sellerIdentity, replacementChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    const replacementPromise = manager.handleSpendingAuth(buyerIdentity.peerId, replacement, mux);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    expect(manager.channelsClient.reserve).toHaveBeenCalledOnce();

    resolveClose('0xclose-hash');
    await expect(replacementPromise).resolves.toBe('reserved');

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(2);
    expect(store.getChannel(priorChannelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(store.getChannel(replacementChannelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(manager.getChannelByPeer(buyerIdentity.peerId)?.sessionId).toBe(replacementChannelId);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
  });

  it('keeps the replacement session active when a superseded channel is evicted afterwards', async () => {
    const priorChannelId = makeChannelId(118);
    const replacementChannelId = makeChannelId(119);

    const priorReserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, priorChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, priorReserve, mux);
    const priorAuth = await buildSpendingAuth(buyerIdentity, sellerIdentity, priorChannelId, {
      cumulativeAmount: 200_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, priorAuth, mux);

    const replacement = await buildSpendingAuth(buyerIdentity, sellerIdentity, replacementChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });

    // checkTimeouts snapshots the active channels before it awaits getSession.
    // Negotiate the replacement inside that await so the eviction below runs
    // against a channel the buyer has already moved off of.
    let negotiated = false;
    vi.spyOn(manager.channelsClient, 'getSession').mockImplementation(async () => {
      if (!negotiated) {
        negotiated = true;
        await manager.handleSpendingAuth(buyerIdentity.peerId, replacement, mux);
      }
      // Prior channel is already closed on-chain — checkTimeouts evicts it locally.
      return makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 });
    });

    await manager.checkTimeouts();

    // Evicting the superseded channel must not deactivate the buyer, who now
    // belongs to the replacement channel.
    expect(store.getChannel(priorChannelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(store.getChannel(replacementChannelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(manager.getChannelByPeer(buyerIdentity.peerId)?.sessionId).toBe(replacementChannelId);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
  });

  it('closes a zero-spend prior channel before reserving a replacement channel', async () => {
    const priorChannelId = makeChannelId(112);
    const replacementChannelId = makeChannelId(113);

    const priorReserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, priorChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, priorReserve, mux);
    manager.onBuyerDisconnect(buyerIdentity.peerId);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );

    const replacement = await buildSpendingAuth(buyerIdentity, sellerIdentity, replacementChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, replacement, mux);

    expect(result).toBe('reserved');
    expect(manager.channelsClient.close).toHaveBeenCalledWith(
      expect.anything(), priorChannelId, 0n, '0x', '0x',
    );
    expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(2);
    expect(store.getChannel(priorChannelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(store.getChannel(replacementChannelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
  });

  it('keeps the prior channel active and rejects replacement reserve when close fails', async () => {
    const priorChannelId = makeChannelId(114);
    const replacementChannelId = makeChannelId(115);

    const priorReserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, priorChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, priorReserve, mux);
    manager.onBuyerDisconnect(buyerIdentity.peerId);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );
    vi.mocked(manager.channelsClient.close).mockRejectedValue(new Error('temporary RPC failure'));

    const replacement = await buildSpendingAuth(buyerIdentity, sellerIdentity, replacementChannelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, replacement, mux);

    expect(result).toBe('rejected');
    expect(manager.channelsClient.reserve).toHaveBeenCalledOnce();
    expect(store.getChannel(priorChannelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(store.getChannel(replacementChannelId)).toBeNull();
  });

  it('test_handleSpendingAuth_subsequent: validates monotonic increase', async () => {

    const channelId = makeChannelId(2);

    const payload1 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload1, mux);

    const payload2 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 200_000n });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload2, mux);

    expect(mux.sentAuthAcks.length).toBe(1);
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);
  });

  it('accepts first reserve with zero metadata', async () => {
    const channelId = makeChannelId(24);

    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    payload.metadata = encodeMetadata(ZERO_METADATA);
    payload.metadataHash = ZERO_METADATA_HASH;

    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    expect(result).toBe('reserved');
    expect(manager.channelsClient.reserve).toHaveBeenCalledOnce();
    expect(mux.sentAuthAcks.length).toBe(1);
    expect(store.getChannel(channelId)!.latestMetadata).toBe(encodeMetadata(ZERO_METADATA));
  });

  /** Metadata as a buyer that has not upgraded to v5 signs it (no speech characters). */
  const encodeMetadataV4 = (inputTokens: bigint, outputTokens: bigint, requests: bigint) => AbiCoder.defaultAbiCoder().encode(
    ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256',
      'tuple(bytes32 serviceId,uint256 cumulativeAmount,uint256 cumulativeInputTokens,uint256 cumulativeCachedInputTokens,uint256 cumulativeOutputTokens,uint256 cumulativeRequestCount,uint256 cumulativeOutputImages,uint256 cumulativeVideoGenerations,uint256 cumulativeVideoSeconds)[]'],
    [4n, inputTokens, outputTokens, requests, 0n, 0n, 0n, []],
  );

  it('accepts a SpendingAuth signed over v4 metadata and keeps its bytes for settlement', async () => {
    const channelId = makeChannelId(26);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);

    manager.recordSpend(channelId, 200_000n, { inputTokens: 100, outputTokens: 50 });
    const metadata = encodeMetadataV4(100n, 50n, 1n);
    const metadataHash = keccak256(metadata);
    const spendingAuthSig = await signSpendingAuth(buyerIdentity.wallet, makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR), {
      channelId, cumulativeAmount: 200_000n, metadataHash,
    });
    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, {
      channelId, cumulativeAmount: '200000', metadataHash, metadata, spendingAuthSig,
    }, mux);

    expect(result).toBe('accepted');
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);
    expect(store.getChannel(channelId)!.latestMetadata).toBe(metadata);
  });

  it('keeps a re-signed SpendingAuth at the same amount when its metadata changed, and settles with it', async () => {
    const channelId = makeChannelId(28);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    const domain = makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR);
    const signAt = async (metadata: string) => {
      const metadataHash = keccak256(metadata);
      const spendingAuthSig = await signSpendingAuth(buyerIdentity.wallet, domain, { channelId, cumulativeAmount: 200_000n, metadataHash });
      return { channelId, cumulativeAmount: '200000', metadataHash, metadata, spendingAuthSig };
    };
    manager.recordSpend(channelId, 200_000n, { inputTokens: 100, outputTokens: 50 });
    const headroom = await signAt(encodeMetadataV4(100n, 50n, 1n));
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, headroom, mux)).toBe('accepted');
    // The buyer attributes the same signed amount (e.g. to a Colony worker): new metadata, same cumulative.
    const attributed = await signAt(encodeMetadataV4(200n, 80n, 2n));
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, attributed, mux)).toBe('accepted');
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);
    expect(store.getChannel(channelId)!.latestMetadata).toBe(attributed.metadata);
    expect(store.getChannel(channelId)!.latestSpendingAuthSig).toBe(attributed.spendingAuthSig);

    // A plain retransmission of the retained auth changes nothing.
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, attributed, mux)).toBe('accepted');

    vi.mocked(manager.channelsClient.close).mockClear();
    await manager.settleSession(buyerIdentity.peerId);
    expect(manager.channelsClient.close).toHaveBeenCalledWith(
      expect.anything(), channelId, 200_000n, attributed.metadata, attributed.spendingAuthSig,
    );
  });

  it('fills in the v4 zero metadata a buyer signed without sending its bytes', async () => {
    const channelId = makeChannelId(27);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    const zeroV4 = encodeMetadataV4(0n, 0n, 0n);
    payload.metadata = '';
    payload.metadataHash = keccak256(zeroV4);

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux)).toBe('reserved');
    expect(store.getChannel(channelId)!.latestMetadata).toBe(zeroV4);
  });

  it('refuses a SpendingAuth that signs more tokens than the seller served', async () => {
    const channelId = makeChannelId(29);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    manager.recordSpend(channelId, 1_000n, { inputTokens: 100, outputTokens: 50 });

    const inflated = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_000n, cumulativeInputTokens: 100n, cumulativeOutputTokens: 500_000_000_000n,
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, inflated, mux)).toBe('rejected');
    expect(manager.getAcceptedCumulative(channelId)).toBe(0n);

    const served = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_000n, cumulativeInputTokens: 100n, cumulativeOutputTokens: 50n,
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, served, mux)).toBe('accepted');
  });

  it('flags a buyer that signs far more tokens than were served, not one a little over', async () => {
    const flagged: string[] = [];
    manager.onBuyerFlagged = (buyerPeerId) => flagged.push(buyerPeerId);
    const channelId = makeChannelId(36);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    manager.recordSpend(channelId, 1_000n, { inputTokens: 100, outputTokens: 50 });

    const littleOver = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_000n, cumulativeInputTokens: 100n, cumulativeOutputTokens: 500n,
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, littleOver, mux)).toBe('rejected');
    expect(flagged).toEqual([]);

    const farOver = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_000n, cumulativeInputTokens: 100n, cumulativeOutputTokens: 500_000_000_000n,
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, farOver, mux)).toBe('rejected');
    expect(flagged).toEqual([buyerIdentity.peerId]);
  });

  it('checks the counts the stats contract reads even in metadata the full decoder refuses', async () => {
    const channelId = makeChannelId(33);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    manager.recordSpend(channelId, 1_000n, { inputTokens: 100, outputTokens: 50 });
    // Version 99 has no full layout; the stats contract still reads input and output from words 2 and 3.
    const metadata = AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256', 'uint256', 'uint256'], [99n, 100n, 500_000_000_000n, 1n]);
    const metadataHash = keccak256(metadata);
    const spendingAuthSig = await signSpendingAuth(buyerIdentity.wallet, makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR), {
      channelId, cumulativeAmount: 1_000n, metadataHash,
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, {
      channelId, cumulativeAmount: '1000', metadataHash, metadata, spendingAuthSig,
    }, mux)).toBe('rejected');
  });

  it('does not check token counts on a channel charged without them', async () => {
    const channelId = makeChannelId(35);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    manager.recordSpend(channelId, 1_000n);
    const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_000n, cumulativeInputTokens: 100n, cumulativeOutputTokens: 50n,
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
  });

  it('gives no token allowance for images the buyer signs but the seller never served', async () => {
    const channelId = makeChannelId(34);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    manager.recordSpend(channelId, 1_000n, { inputTokens: 100, outputTokens: 50 });
    const metadata = encodeMetadata({
      cumulativeInputTokens: 100n, cumulativeOutputTokens: 1_000_000_000n, cumulativeRequestCount: 1n, cumulativeOutputImages: 1_000_000n,
    });
    const metadataHash = keccak256(metadata);
    const spendingAuthSig = await signSpendingAuth(buyerIdentity.wallet, makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR), {
      channelId, cumulativeAmount: 1_000n, metadataHash,
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, {
      channelId, cumulativeAmount: '1000', metadataHash, metadata, spendingAuthSig,
    }, mux)).toBe('rejected');
  });

  it('waits for usage still being recorded before judging signed token counts', async () => {
    const channelId = makeChannelId(31);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    // The answer reached the buyer, which signed it before the seller recorded its usage.
    manager.beginBillableRequest(buyerIdentity.peerId);
    const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_000n, cumulativeInputTokens: 100n, cumulativeOutputTokens: 50n,
    });
    const pending = manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.recordSpend(channelId, 1_000n, { inputTokens: 100, outputTokens: 50 });
    manager.endBillableRequest(buyerIdentity.peerId);
    expect(await pending).toBe('accepted');
  });

  it('after a restart, meters from the first auth the buyer sends, which may sign usage served before it', async () => {
    const channelId = makeChannelId(32);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true }), mux);
    manager.recordSpend(channelId, 1_000n, { inputTokens: 100, outputTokens: 50 });
    const signed = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_000n, cumulativeInputTokens: 100n, cumulativeOutputTokens: 50n,
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, signed, mux)).toBe('accepted');
    // Served before the restart, never signed: the restart loses its usage.
    manager.recordSpend(channelId, 9_000n, { inputTokens: 1_000, outputTokens: 500 });

    const restarted = new SellerPaymentManager(sellerIdentity, {
      rpcUrl: 'http://127.0.0.1:8545', channelsContractAddress: CONTRACT_ADDR, chainId: CHAIN_ID, dataDir: tempDir,
    }, store);
    // Served after the restart, before the buyer's next auth arrives.
    restarted.recordSpend(channelId, 5_000n, { inputTokens: 5_000, outputTokens: 5_000 });
    // An auth that fails its signature check sets no baseline.
    const forged = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 10_000n, cumulativeInputTokens: 1_100n, cumulativeOutputTokens: 500_000_000_000n,
    });
    expect(await restarted.handleSpendingAuth(buyerIdentity.peerId, { ...forged, spendingAuthSig: signed.spendingAuthSig }, mux)).toBe('rejected');

    const catchUp = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 10_000n, cumulativeInputTokens: 1_100n, cumulativeOutputTokens: 550n,
    });
    expect(await restarted.handleSpendingAuth(buyerIdentity.peerId, catchUp, mux)).toBe('accepted');
    const afterRestart = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 15_000n, cumulativeInputTokens: 6_100n, cumulativeOutputTokens: 5_550n,
    });
    expect(await restarted.handleSpendingAuth(buyerIdentity.peerId, afterRestart, mux)).toBe('accepted');

    const inflated = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 16_000n, cumulativeInputTokens: 6_100n, cumulativeOutputTokens: 500_000_000_000n,
    });
    expect(await restarted.handleSpendingAuth(buyerIdentity.peerId, inflated, mux)).toBe('rejected');
  });

  it('rejects SpendingAuth when raw metadata does not match signed metadataHash', async () => {
    const channelId = makeChannelId(22);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 200_000n,
      cumulativeInputTokens: 100n,
      cumulativeOutputTokens: 50n,
    });
    payload.metadata = encodeMetadata({
      cumulativeInputTokens: 999n,
      cumulativeOutputTokens: 50n,
      cumulativeRequestCount: 0n,
    });

    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    expect(result).toBe('rejected');
    expect(manager.getAcceptedCumulative(channelId)).toBe(0n);
    expect(store.getChannel(channelId)!.latestMetadata).toBe(reservePayload.metadata);
  });

  it('rejects SpendingAuth when raw metadata is malformed non-hex', async () => {
    const channelId = makeChannelId(25);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 200_000n,
    });
    payload.metadata = 'not-hex';

    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    expect(result).toBe('rejected');
    expect(manager.getAcceptedCumulative(channelId)).toBe(0n);
    expect(store.getChannel(channelId)!.latestMetadata).toBe(reservePayload.metadata);
  });

  it('bills nothing that finishes after a stopping node closed its connections', async () => {
    const channelId = makeChannelId(98);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);
    manager.recordSpend(channelId, 100_000n);

    manager.markConnectionsClosed();
    manager.recordSpend(channelId, 300_000n);

    expect(manager.connectionsClosed).toBe(true);
    expect(manager.getCumulativeSpend(channelId)).toBe(100_000n);
  });

  it('keeps the buyer lock free while an auth waits for the top-up that covers it', async () => {
    const channelId = makeChannelId(99);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);
    expect(manager.getAcceptedCumulative(channelId)).toBe(900_000n);
    expect(manager.getCumulativeSpend(channelId)).toBe(900_000n);

    let releaseTopUp!: () => void;
    const topUpBlocker = new Promise<void>((resolve) => { releaseTopUp = resolve; });
    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockImplementation(async () => {
      await topUpBlocker;
      return '0xtopup-hash';
    });

    const topUpPayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '02'.repeat(32),
    });
    const topUpPromise = manager.handleSpendingAuth(buyerIdentity.peerId, topUpPayload, mux);

    while (topUpSpy.mock.calls.length === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }

    const followUpPayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_500_000n,
      reserveMaxAmount: '1000000',
    });
    const followUpPromise = manager.handleSpendingAuth(buyerIdentity.peerId, followUpPayload, mux);
    await new Promise<void>((r) => setImmediate(r));

    expect(manager.getAcceptedCumulative(channelId)).toBe(900_000n);

    // The auth only the new ceiling covers waits outside the buyer lock, so
    // the buyer's requests are not held behind the mining top-up.
    await manager.waitForPendingAuths(buyerIdentity.peerId);
    expect(manager.getAcceptedCumulative(channelId)).toBe(900_000n);

    releaseTopUp();
    await Promise.all([topUpPromise, followUpPromise]);

    expect(manager.getAcceptedCumulative(channelId)).toBe(1_500_000n);
    expect(manager.getCumulativeSpend(channelId) >= manager.getAcceptedCumulative(channelId)).toBe(false);
  });

  describe('disconnect while an auth is parked behind a mining top-up', () => {
    /**
     * A channel at 900k accepted with a top-up to 2M mining, a 1.5M auth
     * parked until it lands, and the buyer just disconnected.
     */
    async function parkAuthThenDisconnect(channelId: string) {
      await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
        isReserve: true, reserveMaxAmount: '1000000',
      }), mux);
      await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
        cumulativeAmount: 900_000n, reserveMaxAmount: '1000000',
      }), mux);

      let releaseTopUp!: () => void;
      const topUpBlocker = new Promise<void>((resolve) => { releaseTopUp = resolve; });
      const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockImplementation(async () => {
        await topUpBlocker;
        return '0xtopup-hash';
      });
      const topUp = manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
        isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '03'.repeat(32),
      }), mux);
      while (topUpSpy.mock.calls.length === 0) await new Promise<void>((r) => setImmediate(r));

      // The buyer signed for work above the old ceiling; the seller parks the
      // auth until the top-up lands. Then the buyer disconnects.
      const parked = manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
        cumulativeAmount: 1_500_000n, reserveMaxAmount: '1000000',
      }), mux);
      await new Promise<void>((r) => setImmediate(r));
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      await new Promise<void>((r) => setImmediate(r));

      const landTopUp = async () => {
        releaseTopUp();
        await Promise.all([topUp, parked]);
      };
      return { landTopUp };
    }

    it('is still judged during drain when the auth arrived just before its buyer left', async () => {
      const channelId = makeChannelId(95);
      const { landTopUp } = await parkAuthThenDisconnect(channelId);
      manager.recordSpend(channelId, 1_600_000n);
      const late = manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
        cumulativeAmount: 1_600_000n, reserveMaxAmount: '1000000',
      }), mux);
      let drained = false;
      const draining = manager.drainPendingPayments(60_000, () => false).then(() => { drained = true; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(drained).toBe(false);
      await landTopUp();
      await draining;
      expect(await late).toBe('accepted');
      await vi.waitFor(() => expect(vi.mocked(manager.channelsClient.close).mock.calls[0]?.[2]).toBe(1_600_000n));
    });

    it('closes at the parked auth, not at the old ceiling', async () => {
      const channelId = makeChannelId(96);
      const { landTopUp } = await parkAuthThenDisconnect(channelId);

      await landTopUp();
      await vi.waitFor(() => {
        expect(manager.channelsClient.close).toHaveBeenCalledOnce();
      });

      expect(vi.mocked(manager.channelsClient.close).mock.calls[0]![2]).toBe(1_500_000n);
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    });

    it('admits no new work on the channel while the close waits for the parked auth', async () => {
      const channelId = makeChannelId(95);
      const { landTopUp } = await parkAuthThenDisconnect(channelId);

      // The close is waiting for the parked auth, not yet sent. The channel
      // already counts as closing, so the request handler holds a billable
      // request from a reconnected buyer until the close finishes.
      expect(manager.channelsClient.close).not.toHaveBeenCalled();
      expect(manager.hasClosingChannel(buyerIdentity.peerId)).toBe(true);
      expect(await manager.waitForClosingChannel(buyerIdentity.peerId, 10)).toBe(false);

      await landTopUp();
      expect(await manager.waitForClosingChannel(buyerIdentity.peerId, 1_000)).toBe(true);
      expect(vi.mocked(manager.channelsClient.close).mock.calls[0]![2]).toBe(1_500_000n);
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
    });

    it('rejects a replacement reserve instead of holding the buyer lock the parked auth needs', async () => {
      const channelId = makeChannelId(94);
      const replacementChannelId = makeChannelId(93);
      const { landTopUp } = await parkAuthThenDisconnect(channelId);

      // The reconnected buyer opens a replacement channel. Joining the close
      // with the buyer lock held would block the parked auth until the close
      // gave up waiting and settled at the old amount.
      const replacement = await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, replacementChannelId, {
        isReserve: true, reserveMaxAmount: '1000000',
      }), mux);
      expect(replacement).toBe('rejected');
      expect(manager.channelsClient.close).not.toHaveBeenCalled();

      await landTopUp();
      expect(await manager.waitForClosingChannel(buyerIdentity.peerId, 1_000)).toBe(true);
      expect(vi.mocked(manager.channelsClient.close).mock.calls[0]![2]).toBe(1_500_000n);

      // Once the old channel is closed, the buyer's retry opens the replacement.
      await expect(manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, replacementChannelId, {
        isReserve: true, reserveMaxAmount: '1000000',
      }), mux)).resolves.toBe('reserved');
      expect(manager.getChannelByPeer(buyerIdentity.peerId)?.sessionId).toBe(replacementChannelId);
    });
  });

  it('keeps an auth waiting through a top-up that lands while the one covering it is queued behind', async () => {
    const channelId = makeChannelId(98);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    const auth = (amount: bigint) => buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: amount, reserveMaxAmount: '1000000' });
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(900_000n), mux);
    const releases: Array<() => void> = [];
    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockImplementation(async () => {
      await new Promise<void>((resolve) => { releases.push(resolve); });
      return '0xtopup';
    });
    // The chain holds whatever ceiling has landed.
    vi.spyOn(manager.channelsClient, 'getSession').mockImplementation(async () => makeOnChainChannel(buyerIdentity, sellerIdentity, {
      deposit: manager.getReserveMax(channelId),
    }));
    const reserveAuth = async (max: string, salt: string) => manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: max, salt: '0x' + salt.repeat(32),
    }), mux);

    // A top-up to 2M mines; one to 4M is queued behind it.
    await reserveAuth('2000000', '31');
    while (topUpSpy.mock.calls.length === 0) await new Promise<void>((r) => setImmediate(r));
    await reserveAuth('4000000', '32');
    // Auths the buyer signed against the higher ceilings wait for them.
    const at1800k = manager.handleSpendingAuth(buyerIdentity.peerId, await auth(1_800_000n), mux);
    const at3m = manager.handleSpendingAuth(buyerIdentity.peerId, await auth(3_000_000n), mux);
    await new Promise<void>((r) => setImmediate(r));

    // 2M lands. The 4M top-up is not eligible until the 1.8M auth it let in
    // is accepted, so for a moment no top-up is running: the 3M auth must
    // keep waiting rather than be judged against the 2M ceiling.
    releases.shift()!();
    expect(await at1800k).toBe('accepted');
    while (topUpSpy.mock.calls.length < 2) await new Promise<void>((r) => setImmediate(r));
    releases.shift()!();

    expect(await at3m).toBe('accepted');
    expect({ ceiling: manager.getReserveMax(channelId), accepted: manager.getAcceptedCumulative(channelId) })
      .toEqual({ ceiling: 4_000_000n, accepted: 3_000_000n });
  });

  it('stops waiting for a pending top-up that does not start, and rejects the auth above the ceiling', async () => {
    const channelId = makeChannelId(97);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 500_000n, reserveMaxAmount: '1000000',
    }), mux);
    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockResolvedValue('0xtopup');
    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 1_000_000n }));
    // 50% settled: below the 85% threshold, so this top-up stays pending.
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '33'.repeat(32),
    }), mux);
    const started = Date.now();

    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_500_000n, reserveMaxAmount: '1000000',
    }), mux);

    expect({ result, waitedUnder5s: Date.now() - started < 5_000, topUps: topUpSpy.mock.calls.length })
      .toEqual({ result: 'rejected', waitedUnder5s: true, topUps: 0 });
  });

  it('submits a top-up only once the contract would accept it, and never inside the buyer lock', async () => {
    const channelId = makeChannelId(120);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    const auth = (amount: bigint) => buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: amount, reserveMaxAmount: '1000000' });
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(500_000n), mux);
    let release!: () => void;
    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockImplementation(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return '0xtopup';
    });

    // 50% settled is below the 85% threshold: nothing is sent to the chain.
    const topUp = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '20'.repeat(32),
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);
    expect(topUpSpy).not.toHaveBeenCalled();
    expect(manager.hasPendingTopUp(channelId)).toBe(true);
    // Stored, so a restart before it lands can still submit it.
    expect(store.getChannel(channelId)).toMatchObject({ reserveMaxAmount: '2000000', latestReserveAuthSig: topUp.spendingAuthSig });

    // At 90% it is submitted, in the background: later auths do not wait for it.
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(900_000n), mux)).toBe('accepted');
    while (topUpSpy.mock.calls.length === 0) await new Promise<void>((r) => setImmediate(r));
    expect(topUpSpy.mock.calls[0]?.[2]).toBe(900_000n);
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(950_000n), mux)).toBe('accepted');
    expect(manager.getAcceptedCumulative(channelId)).toBe(950_000n);
    // A stop waits for it only for a bounded time.
    expect(await manager.waitForRunningTopUps(20)).toBe(false);

    release();
    expect(await manager.waitForRunningTopUps(1_000)).toBe(true);
    expect(topUpSpy).toHaveBeenCalledTimes(1);
    expect(manager.getReserveMax(channelId)).toBe(2_000_000n);
    expect(manager.hasPendingTopUp(channelId)).toBe(false);
    // Landed: nothing is left in the store to resubmit.
    expect(store.getChannel(channelId)).toMatchObject({ reserveMaxAmount: null, latestReserveAuthSig: null, latestReserveDeadline: null });
  });

  it('asks the buyer for spend above its signed amount as soon as a top-up lands', async () => {
    const channelId = makeChannelId(125);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    // The buyer signed the confirmed deposit; the last response cost more, and the top-up covers it.
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_000_000n, reserveMaxAmount: '1000000',
    }), mux);
    manager.recordSpend(channelId, 1_050_000n);
    vi.spyOn(manager.channelsClient, 'topUp').mockResolvedValue('0xtopup');
    const needAuthsBefore = mux.sentNeedAuths.length;

    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '25'.repeat(32),
    }), mux);
    expect(await manager.waitForRunningTopUps(1_000)).toBe(true);

    expect(manager.getReserveMax(channelId)).toBe(2_000_000n);
    expect(mux.sentNeedAuths.slice(needAuthsBefore)).toEqual([expect.objectContaining({
      channelId,
      requiredCumulativeAmount: '1050000',
      currentAcceptedCumulative: '1000000',
    })]);
  });

  it('ignores a replay of the top-up being submitted, so it is never sent again after it lands', async () => {
    const channelId = makeChannelId(121);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    const auth = (amount: bigint, ceiling: string) => buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: amount, reserveMaxAmount: ceiling });
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(900_000n, '1000000'), mux);
    let release!: () => void;
    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockImplementation(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return '0xtopup';
    });
    const topUp = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '21'.repeat(32),
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, topUp, mux);
    while (topUpSpy.mock.calls.length === 0) await new Promise<void>((r) => setImmediate(r));

    // The buyer replays the same ReserveAuth while it is mining.
    await manager.handleSpendingAuth(buyerIdentity.peerId, topUp, mux);
    release();
    await manager.waitForTopUp(channelId);
    expect(manager.getReserveMax(channelId)).toBe(2_000_000n);

    // Spend passes the new threshold: nothing is resubmitted, the channel stays open.
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(1_800_000n, '2000000'), mux);
    await manager.waitForTopUp(channelId);
    expect(topUpSpy).toHaveBeenCalledTimes(1);
    expect(manager.hasPendingTopUp(channelId)).toBe(false);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
  });

  it('submits a top-up made eligible by an auth accepted during the threshold read', async () => {
    const channelId = makeChannelId(122);
    let releaseThreshold!: () => void;
    vi.spyOn(manager.channelsClient, 'getTopUpSettledThresholdBps').mockImplementation(() => new Promise((resolve) => {
      releaseThreshold = () => resolve(8_500n);
    }));
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    const auth = (amount: bigint) => buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: amount, reserveMaxAmount: '1000000' });
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(500_000n), mux);
    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockResolvedValue('0xtopup');

    // The top-up is checked at 50% while the threshold read is pending...
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '22'.repeat(32),
    }), mux);
    // ...and 90% is accepted before the read answers.
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(900_000n), mux);
    releaseThreshold();
    await manager.waitForTopUp(channelId);

    expect(topUpSpy).toHaveBeenCalledTimes(1);
    expect(topUpSpy.mock.calls[0]?.[2]).toBe(900_000n);
    expect(manager.getReserveMax(channelId)).toBe(2_000_000n);
  });

  it('lets running requests finish and be signed for before closing on a failed background top-up', async () => {
    const channelId = makeChannelId(123);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    const auth = (amount: bigint) => buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: amount, reserveMaxAmount: '1000000' });
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(900_000n), mux);
    manager.recordSpend(channelId, 900_000n);
    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('execution reverted: InsufficientBalance'));

    // A request admitted while the top-up is mining is still being served when it fails.
    manager.beginBillableRequest(buyerIdentity.peerId);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '23'.repeat(32),
    }), mux);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(manager.isChannelBlocked(channelId)).toBe(true);
    expect(manager.channelsClient.close).not.toHaveBeenCalled();

    // It finishes, its cost is recorded and signed, then the channel closes at it.
    manager.recordSpend(channelId, 60_000n);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(960_000n), mux);
    manager.endBillableRequest(buyerIdentity.peerId);
    await manager.waitForTopUp(channelId);
    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    expect((manager.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toBe(960_000n);
  });

  it('holds an auth sent right behind its top-up until the top-up lands, without blocking other auths', async () => {
    const channelId = makeChannelId(124);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    const auth = (amount: bigint) => buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: amount, reserveMaxAmount: '1000000' });
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(900_000n), mux);
    let release!: () => void;
    vi.spyOn(manager.channelsClient, 'topUp').mockImplementation(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return '0xtopup';
    });
    const topUp = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '24'.repeat(32),
    });
    const [over, within] = await Promise.all([auth(1_500_000n), auth(950_000n)]);

    // Dispatched back-to-back, as the node does with decoded frames.
    const topUpDone = manager.handleSpendingAuth(buyerIdentity.peerId, topUp, mux);
    const overDone = manager.handleSpendingAuth(buyerIdentity.peerId, over, mux);
    await topUpDone;
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    // Another auth is processed while the top-up mines.
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, within, mux)).toBe('accepted');

    release();
    expect(await overDone).toBe('accepted');
    expect(manager.getAcceptedCumulative(channelId)).toBe(1_500_000n);
    expect(manager.getReserveMax(channelId)).toBe(2_000_000n);
  });

  it('clears a top-up already covered by the ceiling without leaving the channel stuck', async () => {
    const channelId = makeChannelId(125);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    // A deferred top-up the chain already covers (raised elsewhere).
    manager['_pendingTopUp'].set(channelId, { newMaxAmount: 1_000_000n, deadline: Math.floor(Date.now() / 1000) + 3600, reserveAuthSig: '0x' });
    const auth = (amount: bigint, ceiling = '1000000') => buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: amount, reserveMaxAmount: ceiling });
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(500_000n), mux);
    await expect(manager.waitForTopUp(channelId, 1_000)).resolves.toBe(true);
    expect(manager.isTopUpRunning(channelId)).toBe(false);

    // A real top-up still runs afterwards.
    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockResolvedValue('0xtopup');
    await manager.handleSpendingAuth(buyerIdentity.peerId, await auth(900_000n), mux);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '2000000', salt: '0x' + '25'.repeat(32),
    }), mux);
    await manager.waitForTopUp(channelId);
    expect(topUpSpy).toHaveBeenCalledOnce();
    expect(manager.getReserveMax(channelId)).toBe(2_000_000n);
  });

  it('submits the higher top-up that arrived during the threshold read, not the older one', async () => {
    const channelId = makeChannelId(126);
    let releaseThreshold!: () => void;
    vi.spyOn(manager.channelsClient, 'getTopUpSettledThresholdBps').mockImplementation(() => new Promise((resolve) => {
      releaseThreshold = () => resolve(8_500n);
    }));
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: '1000000',
    }), mux);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n, reserveMaxAmount: '1000000',
    }), mux);
    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp').mockResolvedValue('0xtopup');
    const reserveAuth = (ceiling: string, salt: string) => buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true, reserveMaxAmount: ceiling, salt: '0x' + salt.repeat(32),
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, await reserveAuth('2000000', '26'), mux);
    // A higher top-up arrives while the threshold read is pending.
    await manager.handleSpendingAuth(buyerIdentity.peerId, await reserveAuth('3000000', '27'), mux);
    releaseThreshold();
    await manager.waitForTopUp(channelId);

    expect(topUpSpy).toHaveBeenCalledOnce();
    expect(topUpSpy.mock.calls[0]?.[5]).toBe(3_000_000n);
    expect(manager.getReserveMax(channelId)).toBe(3_000_000n);
    expect(manager.hasPendingTopUp(channelId)).toBe(false);
  });

  it('tracks the largest pending top-up ceiling while retries are deferred', async () => {
    const channelId = makeChannelId(100);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);

    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp')
      .mockRejectedValue(new Error('TopUpThresholdNotMet'));

    const topUp2m = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '02'.repeat(32),
    });
    const topUp3m = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '3000000',
      salt: '0x' + '03'.repeat(32),
    });

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp2m, mux)).toBe('accepted');
    expect(manager.hasPendingTopUp(channelId)).toBe(true);
    expect(manager.getEffectiveReserveMax(channelId)).toBe(1_000_000n);

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp3m, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);
    expect(manager.hasPendingTopUp(channelId)).toBe(true);
    expect(manager.getEffectiveReserveMax(channelId)).toBe(1_000_000n);
    expect(manager.getReserveMax(channelId)).toBe(1_000_000n);
    expect(topUpSpy).toHaveBeenCalledTimes(2);
    expect(topUpSpy.mock.calls[1]?.[5]).toBe(3_000_000n);
  });

  it('defers top-up when delegated account tx backpressure rejects submission', async () => {
    const channelId = makeChannelId(106);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);

    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp')
      .mockRejectedValue(makeInFlightTxLimitError());

    const topUp2m = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '08'.repeat(32),
    });

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp2m, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);
    expect(topUpSpy).toHaveBeenCalledOnce();
    expect(manager.hasPendingTopUp(channelId)).toBe(true);
    expect(manager.getReserveMax(channelId)).toBe(1_000_000n);
    expect(manager.isChannelBlocked(channelId)).toBe(false);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
    expect(manager.channelsClient.close).not.toHaveBeenCalled();
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
  });

  /** Open a channel at a 1000000 reserve with 900000 signed for and spent; returns the 900000 auth. */
  async function openChannelSpent900k(channelId: string): Promise<SpendingAuthPayload> {
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    }), mux);
    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);
    return auth900k;
  }

  for (const [name, error] of [
    ['dropped or replaced', 'Transaction was dropped or replaced'],
    ['reverted on a resubmission', 'execution reverted: TopUpAmountTooLow()'],
  ] as const) {
    it(`keeps serving when a top-up reported ${name} landed on chain`, async () => {
      const channelId = makeChannelId(107);

      await openChannelSpent900k(channelId);

      // The write's receipt wait gave up on the tx, but the chain has the new deposit and deadline.
      const topUpDeadline = Math.floor(Date.now() / 1000) + 7200;
      const topUp = vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error(error));
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 900_000n, deadline: BigInt(topUpDeadline) }),
      );

      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
        isReserve: true,
        reserveMaxAmount: '2000000',
        salt: '0x' + '0a'.repeat(32),
      }), mux)).toBe('accepted');
      await manager.waitForTopUp(channelId);

      const stored = store.getChannel(channelId)!;
      expect({
        topUps: topUp.mock.calls.length,
        reserveMax: manager.getReserveMax(channelId),
        pendingTopUp: manager.hasPendingTopUp(channelId),
        blocked: manager.isChannelBlocked(channelId),
        session: manager.hasSession(buyerIdentity.peerId),
        closed: vi.mocked(manager.channelsClient.close).mock.calls.length,
        status: stored.status,
        storedCeiling: stored.previousConsumption,
        storedDeadline: stored.deadline,
        storedTopUpAuth: stored.latestReserveAuthSig ?? null,
      }).toEqual({
        topUps: 1,
        reserveMax: 2_000_000n,
        pendingTopUp: false,
        blocked: false,
        session: true,
        closed: 0,
        status: CHANNEL_STATUS.ACTIVE,
        storedCeiling: '2000000',
        storedDeadline: topUpDeadline,
        storedTopUpAuth: null,
      });
    });
  }

  // Only a deposit still short is read again; a failed read, an ended or closing channel closes at once.
  for (const [name, expectedReads, readChain] of [
    ['not on chain', 2, (m: SellerPaymentManager, buyer: Identity, seller: Identity) => vi.spyOn(m.channelsClient, 'getSession')
      .mockResolvedValue(makeOnChainChannel(buyer, seller, { deposit: 1_000_000n, settled: 0n }))],
    ['when the chain read fails', 1, (m: SellerPaymentManager) => vi.spyOn(m.channelsClient, 'getSession')
      .mockRejectedValue(new Error('429 Too Many Requests'))],
    ['on a channel no longer active', 1, (m: SellerPaymentManager, buyer: Identity, seller: Identity) => vi.spyOn(m.channelsClient, 'getSession')
      .mockResolvedValue(makeOnChainChannel(buyer, seller, { deposit: 2_000_000n, settled: 900_000n, status: 2 }))],
    ['on a channel the buyer asked to close', 1, (m: SellerPaymentManager, buyer: Identity, seller: Identity) => vi.spyOn(m.channelsClient, 'getSession')
      .mockResolvedValue(makeOnChainChannel(buyer, seller, { deposit: 2_000_000n, settled: 900_000n, closeRequestedAt: 1n }))],
  ] as const) {
    it(`blocks and closes on a top-up reported dropped or replaced ${name}`, async () => {
      const channelId = makeChannelId(108);

      const auth900k = await openChannelSpent900k(channelId);

      vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('Transaction was dropped or replaced'));
      const reads = readChain(manager, buyerIdentity, sellerIdentity);

      const topUpAuth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
        isReserve: true,
        reserveMaxAmount: '2000000',
        salt: '0x' + '0b'.repeat(32),
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUpAuth, mux)).toBe('accepted');
        await vi.advanceTimersByTimeAsync(LANDED_TOP_UP_RECHECK_MS);
        await manager.waitForTopUp(channelId);
      } finally {
        vi.useRealTimers();
      }

      const closeArgs = vi.mocked(manager.channelsClient.close).mock.calls;
      expect({
        closes: closeArgs.map((args) => [args[1], args[2], args[4]]),
        pendingTopUp: manager.hasPendingTopUp(channelId),
        session: manager.hasSession(buyerIdentity.peerId),
        status: store.getChannel(channelId)!.status,
        reads: reads.mock.calls.length,
      }).toEqual({
        closes: [[channelId, 900_000n, auth900k.spendingAuthSig]],
        pendingTopUp: false,
        session: false,
        status: CHANNEL_STATUS.SETTLED,
        reads: expectedReads,
      });
    });
  }

  it('blocks and closes at once, without a chain read, on a top-up that reverts ChannelNotActive', async () => {
    const channelId = makeChannelId(111);

    const auth900k = await openChannelSpent900k(channelId);

    // The contract says the channel is not active: a read could not make it adoptable, so none is made.
    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('execution reverted: ChannelNotActive()'));
    const reads = vi.spyOn(manager.channelsClient, 'getSession')
      .mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 900_000n }));

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '0e'.repeat(32),
    }), mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);

    expect({
      reads: reads.mock.calls.length,
      closes: vi.mocked(manager.channelsClient.close).mock.calls.map((args) => [args[1], args[2], args[4]]),
      pendingTopUp: manager.hasPendingTopUp(channelId),
      session: manager.hasSession(buyerIdentity.peerId),
      status: store.getChannel(channelId)!.status,
    }).toEqual({
      reads: 0,
      closes: [[channelId, 900_000n, auth900k.spendingAuthSig]],
      pendingTopUp: false,
      session: false,
      status: CHANNEL_STATUS.SETTLED,
    });
  });

  it('blocks and closes at once, without a chain read, on a top-up that reverts CloseAlreadyRequested', async () => {
    const channelId = makeChannelId(114);
    const auth900k = await openChannelSpent900k(channelId);

    // The buyer asked to close after an earlier submission landed; a lagging read still shows the deposit and no close request.
    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('execution reverted: CloseAlreadyRequested()'));
    const reads = vi.spyOn(manager.channelsClient, 'getSession')
      .mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 900_000n }));

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '11'.repeat(32),
    }), mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);

    expect({
      reads: reads.mock.calls.length,
      closes: vi.mocked(manager.channelsClient.close).mock.calls.map((args) => [args[1], args[2], args[4]]),
      session: manager.hasSession(buyerIdentity.peerId),
      status: store.getChannel(channelId)!.status,
    }).toEqual({
      reads: 0,
      closes: [[channelId, 900_000n, auth900k.spendingAuthSig]],
      session: false,
      status: CHANNEL_STATUS.SETTLED,
    });
  });

  it('leaves a channel closed during a failed top-up\'s chain read as it is: no ceiling, stored row or second close', async () => {
    const channelId = makeChannelId(110);

    await openChannelSpent900k(channelId);

    // The recovery read is held open; the channel closes meanwhile, then the read answers with the earlier, active snapshot.
    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('Transaction was dropped or replaced'));
    let answerRead: (channel: ReturnType<typeof makeOnChainChannel>) => void = () => {};
    const reads = vi.spyOn(manager.channelsClient, 'getSession')
      .mockImplementation(() => new Promise((resolve) => { answerRead = resolve as typeof answerRead; }));

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '0d'.repeat(32),
    }), mux)).toBe('accepted');
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));

    await manager.settleSession(buyerIdentity.peerId);
    const closedRow = { ...store.getChannel(channelId)! };
    expect(closedRow.status).toBe(CHANNEL_STATUS.SETTLED);

    answerRead(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 900_000n }));
    await manager.waitForTopUp(channelId);

    expect({
      reserveEntry: manager['_reserveMax'].has(channelId),
      blocked: manager.isChannelBlocked(channelId),
      closes: vi.mocked(manager.channelsClient.close).mock.calls.length,
      row: store.getChannel(channelId),
    }).toEqual({
      reserveEntry: false,
      blocked: false,
      closes: 1,
      row: closedRow,
    });
  });

  it('reads a stopping seller\'s failed top-up channel once, without the recheck wait, and blocks and closes it', async () => {
    const channelId = makeChannelId(112);
    const auth900k = await openChannelSpent900k(channelId);

    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('Transaction was dropped or replaced'));
    const reads = vi.spyOn(manager.channelsClient, 'getSession')
      .mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 1_000_000n, settled: 0n }));
    const topUpAuth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '0f'.repeat(32),
    });
    // The node is stopping: its connections are closed, and it waits only briefly for running top-ups.
    manager.markConnectionsClosed();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUpAuth, mux)).toBe('accepted');
      await vi.advanceTimersByTimeAsync(LANDED_TOP_UP_RECHECK_MS);
      await manager.waitForTopUp(channelId);
    } finally {
      vi.useRealTimers();
    }

    expect({
      reads: reads.mock.calls.length,
      closes: vi.mocked(manager.channelsClient.close).mock.calls.map((args) => [args[1], args[2], args[4]]),
      status: store.getChannel(channelId)!.status,
    }).toEqual({
      reads: 1,
      closes: [[channelId, 900_000n, auth900k.spendingAuthSig]],
      status: CHANNEL_STATUS.SETTLED,
    });
  });

  it('leaves a channel closed during a failed top-up\'s chain read as it is when the read shows the top-up did not land', async () => {
    const channelId = makeChannelId(113);
    await openChannelSpent900k(channelId);

    // The first read is held open while the channel closes; it then shows the old deposit, and so does the recheck.
    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('Transaction was dropped or replaced'));
    const shortDeposit = makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 1_000_000n, settled: 0n });
    let answerRead: (channel: ReturnType<typeof makeOnChainChannel>) => void = () => {};
    const reads = vi.spyOn(manager.channelsClient, 'getSession')
      .mockImplementationOnce(() => new Promise((resolve) => { answerRead = resolve as typeof answerRead; }))
      .mockResolvedValue(shortDeposit);

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '10'.repeat(32),
    }), mux)).toBe('accepted');
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));

    await manager.settleSession(buyerIdentity.peerId);
    const closedRow = { ...store.getChannel(channelId)! };
    expect(closedRow.status).toBe(CHANNEL_STATUS.SETTLED);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      answerRead(shortDeposit);
      await vi.advanceTimersByTimeAsync(LANDED_TOP_UP_RECHECK_MS);
      await manager.waitForTopUp(channelId);
    } finally {
      vi.useRealTimers();
    }

    expect({
      reads: reads.mock.calls.length,
      blocked: manager.isChannelBlocked(channelId),
      blockedEntry: manager['_blockedChannels'].has(channelId),
      closes: vi.mocked(manager.channelsClient.close).mock.calls.length,
      row: store.getChannel(channelId),
    }).toEqual({
      reads: 2,
      blocked: false,
      blockedEntry: false,
      closes: 1,
      row: closedRow,
    });
  });

  it('keeps serving when a failed top-up\'s first chain read still shows the old deposit and the second shows it landed', async () => {
    const channelId = makeChannelId(109);

    await openChannelSpent900k(channelId);

    // The RPC backend that answers first is a block behind.
    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('Transaction was dropped or replaced'));
    const reads = vi.spyOn(manager.channelsClient, 'getSession')
      .mockResolvedValueOnce(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 1_000_000n, settled: 0n }))
      .mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 900_000n }));

    const topUpAuth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '0c'.repeat(32),
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUpAuth, mux)).toBe('accepted');
      await vi.advanceTimersByTimeAsync(LANDED_TOP_UP_RECHECK_MS);
      await manager.waitForTopUp(channelId);
    } finally {
      vi.useRealTimers();
    }

    expect({
      reads: reads.mock.calls.length,
      reserveMax: manager.getReserveMax(channelId),
      blocked: manager.isChannelBlocked(channelId),
      closed: vi.mocked(manager.channelsClient.close).mock.calls.length,
      status: store.getChannel(channelId)!.status,
      storedCeiling: store.getChannel(channelId)!.previousConsumption,
    }).toEqual({
      reads: 2,
      reserveMax: 2_000_000n,
      blocked: false,
      closed: 0,
      status: CHANNEL_STATUS.ACTIVE,
      storedCeiling: '2000000',
    });
  });

  it('rejects a top-up that fails because buyer deposits are insufficient', async () => {
    const channelId = makeChannelId(103);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);

    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('execution reverted: InsufficientBalance'));

    const topUp2m = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '05'.repeat(32),
    });

    // The ReserveAuth is valid; the on-chain topUp() fails in the background.
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp2m, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);
    expect(manager.channelsClient.settle).not.toHaveBeenCalled();
    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    const closeArgs = (manager.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(closeArgs[1]).toBe(channelId);
    expect(closeArgs[2]).toBe(900_000n);
    expect(closeArgs[4]).toBe(auth900k.spendingAuthSig);
    expect(manager.hasPendingTopUp(channelId)).toBe(false);
    expect(manager.isChannelBlocked(channelId)).toBe(false);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
  });

  it('blocks a buyer channel whose SpendingAuth can no longer be received and closes it', async () => {
    const channelId = makeChannelId(106);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 400_000n,
      reserveMaxAmount: '1000000',
    }), mux);

    const settle = vi.spyOn(manager, 'settleSession').mockResolvedValue(undefined);
    expect(manager.blockChannelForBuyer(buyerIdentity.peerId, 'Payment payload too large')).toBe(true);
    expect(manager.isChannelBlocked(channelId)).toBe(true);
    await vi.waitFor(() => expect(settle).toHaveBeenCalledWith(buyerIdentity.peerId));
    // Already blocked, and unknown buyers have nothing to block.
    expect(manager.blockChannelForBuyer(buyerIdentity.peerId, 'again')).toBe(false);
    expect(manager.blockChannelForBuyer('0x' + 'ab'.repeat(20), 'unknown')).toBe(false);
    expect(settle).toHaveBeenCalledOnce();
  });

  it('waits for requests already being served before closing a blocked channel', async () => {
    const channelId = makeChannelId(108);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    }), mux);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 400_000n,
      reserveMaxAmount: '1000000',
    }), mux);
    const settle = vi.spyOn(manager, 'settleSession').mockResolvedValue(undefined);

    manager.beginBillableRequest(buyerIdentity.peerId);
    expect(manager.blockChannelForBuyer(buyerIdentity.peerId, 'Payment payload too large')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(settle).not.toHaveBeenCalled();

    // Another request on the blocked channel asks for the same close; it
    // joins the waiting one instead of closing now.
    void manager.closeSessionWhenIdle(buyerIdentity.peerId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settle).not.toHaveBeenCalled();

    // The running request records its spend on this channel, then the close starts, once.
    manager.endBillableRequest(buyerIdentity.peerId);
    await vi.waitFor(() => expect(settle).toHaveBeenCalledWith(buyerIdentity.peerId));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settle).toHaveBeenCalledOnce();
  });

  it('refuses a replacement reserve while the old channel still serves a request', async () => {
    const oldChannel = makeChannelId(109);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, oldChannel, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    }), mux);
    await manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, oldChannel, {
      cumulativeAmount: 400_000n,
      reserveMaxAmount: '1000000',
    }), mux);
    const close = vi.spyOn(manager.channelsClient, 'close');
    manager.beginBillableRequest(buyerIdentity.peerId);

    const replacement = await buildSpendingAuth(buyerIdentity, sellerIdentity, makeChannelId(110), {
      isReserve: true,
      reserveMaxAmount: '1000000',
      salt: '0x' + '09'.repeat(32),
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, replacement, mux)).toBe('rejected');
    expect(close).not.toHaveBeenCalled();
    expect(store.getChannel(oldChannel)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    manager.endBillableRequest(buyerIdentity.peerId);
  });

  it('closes a blocked channel with nothing accepted at the on-chain settled amount', async () => {
    const channelId = makeChannelId(107);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);
    const settle = vi.spyOn(manager, 'settleSession');
    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue({
      buyer: buyerIdentity.wallet.address,
      seller: sellerIdentity.wallet.address,
      deposit: 1_000_000n,
      settled: 0n,
      metadataHash: '0x' + '00'.repeat(32),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
      settledAt: 0n,
      closeRequestedAt: 0n,
      status: 1,
    } as never);
    const close = vi.spyOn(manager.channelsClient, 'close').mockRejectedValue(new Error('rpc down'));

    expect(manager.blockChannelForBuyer(buyerIdentity.peerId, 'Payment payload too large')).toBe(true);

    // Unsigned close at the settled amount; settleSession would only defer and
    // forget the block.
    await vi.waitFor(() => expect(close).toHaveBeenCalledWith(expect.anything(), channelId, 0n, '0x', '0x'));
    expect(settle).not.toHaveBeenCalled();
    // The close failed, so the channel stays blocked for the next request.
    expect(manager.isChannelBlocked(channelId)).toBe(true);
  });

  it('blocks the channel if permanent top-up failure cannot close immediately', async () => {
    const channelId = makeChannelId(105);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);

    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('execution reverted: InsufficientBalance'));
    vi.spyOn(manager.channelsClient, 'close').mockRejectedValue(new Error('close estimate failed'));

    const topUp2m = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '07'.repeat(32),
    });

    // The ReserveAuth is valid; the on-chain topUp() fails in the background.
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp2m, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);
    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    expect(manager.hasPendingTopUp(channelId)).toBe(false);
    expect(manager.isChannelBlocked(channelId)).toBe(true);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
  });

  it('keeps a deferred top-up pending when retry hits delegated account tx backpressure', async () => {
    const channelId = makeChannelId(107);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);

    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp')
      .mockRejectedValueOnce(new Error('TopUpThresholdNotMet'))
      .mockRejectedValueOnce(makeInFlightTxLimitError());

    const topUp2m = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '09'.repeat(32),
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp2m, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);
    expect(manager.hasPendingTopUp(channelId)).toBe(true);

    const withinReserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 950_000n,
      reserveMaxAmount: '1000000',
    });
    delete withinReserve.reserveSalt;
    delete withinReserve.reserveMaxAmount;
    delete withinReserve.reserveDeadline;
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, withinReserve, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);

    expect(topUpSpy).toHaveBeenCalledTimes(2);
    expect(manager.hasPendingTopUp(channelId)).toBe(true);
    expect(manager.getReserveMax(channelId)).toBe(1_000_000n);
    expect(manager.isChannelBlocked(channelId)).toBe(false);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
    expect(manager.channelsClient.close).not.toHaveBeenCalled();
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
  });

  it('closes the channel if a deferred top-up retry fails permanently', async () => {
    const channelId = makeChannelId(104);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);

    const topUpSpy = vi.spyOn(manager.channelsClient, 'topUp')
      .mockRejectedValueOnce(new Error('TopUpThresholdNotMet'))
      .mockRejectedValueOnce(new Error('execution reverted: InsufficientBalance'));

    const topUp2m = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '06'.repeat(32),
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp2m, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);
    expect(manager.hasPendingTopUp(channelId)).toBe(true);

    const withinReserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 950_000n,
      reserveMaxAmount: '1000000',
    });
    delete withinReserve.reserveSalt;
    delete withinReserve.reserveMaxAmount;
    delete withinReserve.reserveDeadline;
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, withinReserve, mux)).toBe('accepted');
    await manager.waitForTopUp(channelId);

    expect(topUpSpy).toHaveBeenCalledTimes(2);
    expect(manager.channelsClient.settle).not.toHaveBeenCalled();
    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    const closeArgs = (manager.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(closeArgs[1]).toBe(channelId);
    expect(closeArgs[2]).toBe(950_000n);
    expect(closeArgs[4]).toBe(withinReserve.spendingAuthSig);
    expect(manager.hasPendingTopUp(channelId)).toBe(false);
    expect(manager.isChannelBlocked(channelId)).toBe(false);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
  });

  it('serializes a burst of concurrent SpendingAuth updates and ends at the latest cumulative amount', async () => {
    const channelId = makeChannelId(101);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '3000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const cumulatives = [
      1_100_000n,
      1_200_000n,
      1_300_000n,
      1_400_000n,
      1_500_000n,
      1_600_000n,
      1_700_000n,
      1_800_000n,
      1_900_000n,
      2_000_000n,
    ];

    const payloads = await Promise.all(cumulatives.map((amount) =>
      buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
        cumulativeAmount: amount,
        reserveMaxAmount: '3000000',
      })
    ));

    const results = await Promise.all(payloads.map((payload) =>
      manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux)
    ));

    expect(results.every((result) => result === 'accepted')).toBe(true);
    expect(manager.getAcceptedCumulative(channelId)).toBe(2_000_000n);
  });

  it('handleSpendingAuth ignores pending top-up headroom until on-chain reserve max is updated', async () => {
    const channelId = makeChannelId(102);

    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const auth900k = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 900_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth900k, mux);
    manager.recordSpend(channelId, 900_000n);

    vi.spyOn(manager.channelsClient, 'topUp').mockRejectedValue(new Error('TopUpThresholdNotMet'));

    const topUp2m = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '2000000',
      salt: '0x' + '04'.repeat(32),
    });
    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, topUp2m, mux)).toBe('accepted');
    expect(manager.hasPendingTopUp(channelId)).toBe(true);
    expect(manager.getReserveMax(channelId)).toBe(1_000_000n);
    expect(manager.getEffectiveReserveMax(channelId)).toBe(1_000_000n);

    const followUp = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 1_500_000n,
      reserveMaxAmount: '2000000',
    });

    expect(await manager.handleSpendingAuth(buyerIdentity.peerId, followUp, mux)).toBe('rejected');
    expect(manager.getAcceptedCumulative(channelId)).toBe(900_000n);
  });

  it('recovers an active on-chain channel when local seller session is missing', async () => {
    const channelId = makeChannelId(21);
    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue({
      buyer: buyerIdentity.wallet.address,
      seller: sellerIdentity.wallet.address,
      deposit: 1_000_000n,
      settled: 50_000n,
      metadataHash: ZERO_METADATA_HASH,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
      settledAt: 0n,
      closeRequestedAt: 0n,
      status: 1,
    });

    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 200_000n,
      reserveMaxAmount: undefined,
    });
    delete payload.reserveSalt;
    delete payload.reserveMaxAmount;
    delete payload.reserveDeadline;

    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    expect(result).toBe('accepted');
    expect(manager.channelsClient.reserve).not.toHaveBeenCalled();
    expect(manager.channelsClient.getSession).toHaveBeenCalledWith(channelId);
    expect(mux.sentAuthAcks.length).toBe(1);
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);
    expect(manager.getCumulativeSpend(channelId)).toBe(50_000n);

    const session = store.getChannel(channelId);
    expect(session).not.toBeNull();
    expect(session!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(session!.previousConsumption).toBe('1000000');
    expect(session!.tokensDelivered).toBe('50000');
  });

  it('rejects recovered on-chain session when raw metadata does not match signed metadataHash', async () => {
    const channelId = makeChannelId(23);
    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue({
      buyer: buyerIdentity.wallet.address,
      seller: sellerIdentity.wallet.address,
      deposit: 1_000_000n,
      settled: 50_000n,
      metadataHash: ZERO_METADATA_HASH,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
      settledAt: 0n,
      closeRequestedAt: 0n,
      status: 1,
    });

    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 200_000n,
      cumulativeInputTokens: 100n,
      cumulativeOutputTokens: 50n,
      reserveMaxAmount: undefined,
    });
    delete payload.reserveSalt;
    delete payload.reserveMaxAmount;
    delete payload.reserveDeadline;
    payload.metadata = encodeMetadata({
      cumulativeInputTokens: 999n,
      cumulativeOutputTokens: 50n,
      cumulativeRequestCount: 0n,
    });

    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    expect(result).toBe('rejected');
    expect(manager.channelsClient.reserve).not.toHaveBeenCalled();
    expect(manager.channelsClient.getSession).not.toHaveBeenCalled();
    expect(mux.sentAuthAcks.length).toBe(0);
    expect(store.getChannel(channelId)).toBeNull();
  });

  it('awaitAcceptedAtLeast resolves when a SpendingAuth raises accepted to the target', async () => {
    const channelId = makeChannelId(77);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    // Simulate the race: the request handler is waiting for accepted >= spent
    // while the buyer's catch-up SpendingAuth is still on the wire.
    const waitPromise = manager.awaitAcceptedAtLeast(channelId, 500_000n, 2_000);

    // A late-arriving SpendingAuth unblocks the waiter in a single tick — the
    // request handler resumes instead of emitting a spurious 402.
    const catchUp = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 500_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, catchUp, mux);

    await expect(waitPromise).resolves.toBe(true);
    expect(manager.getAcceptedCumulative(channelId)).toBe(500_000n);
  });

  it('accepts an auth that falls behind spend while requests run in parallel, and keeps the gate on spend', async () => {
    const channelId = makeChannelId(79);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);
    // Request 1 finishes and its NeedAuth asks for 100k; request 2 finishes before the buyer's answer lands.
    manager.recordSpend(channelId, 100_000n);
    manager.recordSpend(channelId, 50_000n);
    const behind = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 100_000n, reserveMaxAmount: '1000000' });
    await expect(manager.handleSpendingAuth(buyerIdentity.peerId, behind, mux)).resolves.toBe('accepted');
    expect(manager.getAcceptedCumulative(channelId)).toBe(100_000n);

    // Still short of spend: a request waiting for the rest is released only by the auth that covers it.
    const waiting = manager.awaitAcceptedAtLeast(channelId, 150_000n, 2_000);
    const covering = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 150_000n, reserveMaxAmount: '1000000' });
    await manager.handleSpendingAuth(buyerIdentity.peerId, covering, mux);
    await expect(waiting).resolves.toBe(true);
  });

  it('rejects a SpendingAuth or top-up from another buyer for a channel it does not own', async () => {
    const channelId = makeChannelId(81);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true, reserveMaxAmount: '1000000' });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);
    const other = createTestIdentity();
    const foreign = await buildSpendingAuth(other, sellerIdentity, channelId, { cumulativeAmount: 900_000n, reserveMaxAmount: '1000000' });
    await expect(manager.handleSpendingAuth(other.peerId, foreign, mux)).resolves.toBe('rejected');
    const foreignTopUp = await buildSpendingAuth(other, sellerIdentity, channelId, { isReserve: true, reserveMaxAmount: '5000000' });
    await expect(manager.handleSpendingAuth(other.peerId, foreignTopUp, mux)).resolves.toBe('rejected');
    expect(manager.getAcceptedCumulative(channelId)).toBe(0n);

    // The owner is unaffected.
    const own = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 100_000n, reserveMaxAmount: '1000000' });
    await expect(manager.handleSpendingAuth(buyerIdentity.peerId, own, mux)).resolves.toBe('accepted');
    expect(manager.getAcceptedCumulative(channelId)).toBe(100_000n);
  });

  it('awaitAcceptedAtLeast returns true immediately when the target is already satisfied', async () => {
    const channelId = makeChannelId(78);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);
    const authPayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 300_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, authPayload, mux);

    await expect(manager.awaitAcceptedAtLeast(channelId, 200_000n, 1_000)).resolves.toBe(true);
  });

  it('awaitAcceptedAtLeast times out with false when the SpendingAuth never arrives', async () => {
    const channelId = makeChannelId(79);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    await expect(manager.awaitAcceptedAtLeast(channelId, 500_000n, 50)).resolves.toBe(false);
  });

  it('awaitAcceptedAtLeast ends with false and unregisters its waiter when its signal is aborted', async () => {
    const channelId = makeChannelId(81);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);
    const waiters = (manager as unknown as { _acceptedWaiters: Map<string, Set<unknown>> })._acceptedWaiters;

    const stop = new AbortController();
    const waitPromise = manager.awaitAcceptedAtLeast(channelId, 500_000n, 60_000, stop.signal);
    expect(waiters.get(channelId)?.size).toBe(1);
    stop.abort();
    await expect(waitPromise).resolves.toBe(false);
    expect(waiters.has(channelId)).toBe(false);
    // An already aborted signal registers nothing.
    await expect(manager.awaitAcceptedAtLeast(channelId, 500_000n, 60_000, stop.signal)).resolves.toBe(false);
    expect(waiters.has(channelId)).toBe(false);
  });

  it('awaitAcceptedAtLeast resolves false when the channel is closed before the target is reached', async () => {
    const channelId = makeChannelId(80);
    const reservePayload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reservePayload, mux);

    const waitPromise = manager.awaitAcceptedAtLeast(channelId, 500_000n, 5_000);

    // Channel eviction (CloseRequested, settle, timeout) must wake waiters
    // with `false` so the request handler correctly 402s instead of being
    // told the target was reached when it wasn't.
    await manager.handleCloseRequested(channelId);

    await expect(waitPromise).resolves.toBe(false);
  });

  it('test_recordSpend: tracks cumulative spend', async () => {

    const channelId = makeChannelId(3);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    manager.recordSpend(channelId, 50_000n);
    expect(manager.getCumulativeSpend(channelId)).toBe(50_000n);

    manager.recordSpend(channelId, 30_000n);
    expect(manager.getCumulativeSpend(channelId)).toBe(80_000n);
  });

  it('test_getChannelByPeer: returns active channel', async () => {

    const channelId = makeChannelId(4);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    const channel = manager.getChannelByPeer(buyerIdentity.peerId);
    expect(channel).not.toBeNull();
    expect(channel!.sessionId).toBe(channelId);
  });

  describe('retained channel reconnect', () => {
    let channelId: string;

    beforeEach(async () => {
      manager = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1', channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID, dataDir: tempDir, settleOnDisconnect: false,
      }, store);
      vi.spyOn(manager.channelsClient, 'reserve').mockResolvedValue('0xreserve');
      vi.spyOn(manager.channelsClient, 'close').mockResolvedValue('0xclose');
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, {
        buyer: buyerIdentity.wallet.address, seller: sellerIdentity.wallet.address,
        deposit: 10_000_000n, settled: 0n,
      }));
      channelId = makeChannelId(90);
      const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux)).toBe('reserved');
      mux.sentAuthAcks.length = 0;
    });

    it.each([0n, 25_000n])('acknowledges a replay at %s without changing earned spend', async (amount) => {
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: amount });
      await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
      manager.recordSpend(channelId, amount);
      const stored = store.getChannel(channelId);
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      mux.sentAuthAcks.length = 0;
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);

      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
      expect(mux.sentAuthAcks).toEqual([{ channelId }]);
      expect(manager.getAcceptedCumulative(channelId)).toBe(amount);
      expect(manager.getCumulativeSpend(channelId)).toBe(amount);
      expect(store.getChannel(channelId)).toEqual(stored);
    });

    it('acknowledges a higher catch-up authorization on reconnect', async () => {
      manager.recordSpend(channelId, 25_000n);
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 25_000n });
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
      expect(mux.sentAuthAcks).toEqual([{ channelId }]);
      expect(manager.getCumulativeSpend(channelId)).toBe(25_000n);
      expect(store.getChannel(channelId)?.latestSpendingAuthSig).toBe(auth.spendingAuthSig);
    });

    it('re-acknowledges a duplicate if the previous acknowledgment was lost', async () => {
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 0n });
      await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
      await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
      expect(mux.sentAuthAcks).toEqual([{ channelId }, { channelId }]);
      expect(manager.channelsClient.getSession).not.toHaveBeenCalled();
    });

    it('retains earned authorization queued before a disconnect without reactivating the buyer', async () => {
      manager.recordSpend(channelId, 25_000n);
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 25_000n });
      const acceptance = manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      expect(await acceptance).toBe('accepted');
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(mux.sentAuthAcks).toEqual([]);
      expect(store.getChannel(channelId)?.latestSpendingAuthSig).toBe(auth.spendingAuthSig);
      expect(manager.getCumulativeSpend(channelId)).toBe(25_000n);
      await manager.checkTimeouts();
      expect(manager.channelsClient.close).toHaveBeenCalledWith(
        expect.anything(), channelId, 25_000n, auth.metadata, auth.spendingAuthSig,
      );
    });

    it('retains earned authorization when reconnect validation cannot read the chain', async () => {
      manager.recordSpend(channelId, 25_000n);
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      vi.mocked(manager.channelsClient.getSession).mockRejectedValue(new Error('RPC unavailable'));
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 25_000n });
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
      expect(store.getChannel(channelId)?.latestSpendingAuthSig).toBe(auth.spendingAuthSig);
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(mux.sentAuthAcks).toEqual([]);
    });

    it('does not reactivate after a disconnect close fails during a pending top-up', async () => {
      manager.recordSpend(channelId, 25_000n);
      manager['_pendingTopUp'].set(channelId, {
        newMaxAmount: 20_000_000n, deadline: Math.floor(Date.now() / 1000) + 3600, reserveAuthSig: '0x',
      });
      let release!: () => void;
      let started!: () => void;
      const toppingUp = new Promise<void>((resolve) => { started = resolve; });
      vi.spyOn(manager.channelsClient, 'topUp').mockImplementation(async () => {
        started();
        await new Promise<void>((resolve) => { release = resolve; });
        return '0xtopup';
      });
      // The topUp() runs in the background, so the auth itself is accepted first.
      vi.spyOn(manager.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(1n);
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 25_000n });
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
      await toppingUp;
      const acksBeforeDisconnect = mux.sentAuthAcks.length;
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      vi.mocked(manager.channelsClient.close).mockRejectedValue(makeInFlightTxLimitError());
      await manager.settleSession(buyerIdentity.peerId, { cleanupOnFailure: true });
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
      release();
      await manager.waitForTopUp(channelId);
      // The top-up landing after the failed close does not bring the session back.
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(mux.sentAuthAcks.length).toBe(acksBeforeDisconnect);
      expect(store.getChannel(channelId)?.latestSpendingAuthSig).toBe(auth.spendingAuthSig);
    });

    it('validates hydrated channels before acknowledging their authorization', async () => {
      const restored = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:1', channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID, dataDir: tempDir,
      }, store);
      vi.spyOn(restored.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 }));
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 0n });
      expect(await restored.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('rejected');
      expect(restored.channelsClient.getSession).toHaveBeenCalledOnce();
      expect(mux.sentAuthAcks).toEqual([]);
    });

    it.each([
      { name: 'closed', override: { status: 2 } },
      { name: 'withdrawn', override: { status: 3 } },
      { name: 'wrong buyer', override: { buyer: '0x' + '11'.repeat(20) } },
      { name: 'wrong seller', override: { seller: '0x' + '22'.repeat(20) } },
      { name: 'close requested', override: { closeRequestedAt: 1n } },
      { name: 'already settled above the replay', override: { settled: 1n } },
    ])('does not reactivate a channel that is $name', async ({ override }) => {
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      vi.mocked(manager.channelsClient.getSession).mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, {
        buyer: buyerIdentity.wallet.address, seller: sellerIdentity.wallet.address,
        deposit: 10_000_000n, settled: 0n, ...override,
      }));
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 0n });
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('rejected');
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(mux.sentAuthAcks).toEqual([]);
    });

    it('does not reactivate on an invalid signature or an unavailable chain read', async () => {
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 0n });
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, { ...auth, spendingAuthSig: '0x' }, mux)).toBe('rejected');
      expect(manager.channelsClient.getSession).not.toHaveBeenCalled();
      vi.mocked(manager.channelsClient.getSession).mockRejectedValue(new Error('RPC unavailable'));
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('rejected');
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(mux.sentAuthAcks).toEqual([]);
    });

    it.each(['close', 'disconnect'] as const)('does not reactivate when another %s occurs during validation', async (event) => {
      manager.onBuyerDisconnect(buyerIdentity.peerId);
      const state = await manager.channelsClient.getSession(channelId);
      let release!: () => void;
      let started!: () => void;
      const reading = new Promise<void>((resolve) => { started = resolve; });
      vi.mocked(manager.channelsClient.getSession).mockImplementation(async () => {
        started();
        await new Promise<void>((resolve) => { release = resolve; });
        return state;
      });
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 0n });
      const result = manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
      await reading;
      if (event === 'close') await manager.settleSession(buyerIdentity.peerId);
      else manager.onBuyerDisconnect(buyerIdentity.peerId);
      release();
      expect(await result).toBe('rejected');
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(mux.sentAuthAcks).toEqual([]);
    });
  });

  it('test_onBuyerDisconnect: session persisted, not closed when settleOnDisconnect=false', async () => {
    const config2: SellerPaymentConfig = {
      rpcUrl: 'http://127.0.0.1:8545',
      channelsContractAddress: CONTRACT_ADDR,
      chainId: CHAIN_ID,
      dataDir: tempDir,
      settleOnDisconnect: false,
    };
    const manager2 = new SellerPaymentManager(sellerIdentity, config2, store);
    vi.spyOn(manager2.channelsClient, 'reserve').mockResolvedValue('0xreserve-hash');
    vi.spyOn(manager2.channelsClient, 'close').mockResolvedValue('0xclose-hash');


    const channelId = makeChannelId(5);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager2.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    expect(manager2.hasSession(buyerIdentity.peerId)).toBe(true);
    manager2.onBuyerDisconnect(buyerIdentity.peerId);
    expect(manager2.hasSession(buyerIdentity.peerId)).toBe(false);

    const session = store.getChannel(channelId);
    expect(session).not.toBeNull();
    expect(session!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(manager2.channelsClient.close).not.toHaveBeenCalled();
  });

  it('test_onBuyerDisconnect_close: calls close with valid metadata from latest auth', async () => {
    const channelId = makeChannelId(10);

    // Reserve
    const payload1 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload1, mux);

    // Accept a SpendingAuth with real metadata, for usage served
    manager.recordSpend(channelId, 0n, { inputTokens: 100, outputTokens: 500 });
    const payload2 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 200_000n,
      cumulativeInputTokens: 100n,
      cumulativeOutputTokens: 500n,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload2, mux);

    // Record some spend so close() is attempted (not zero-cumulative deferral)
    manager.recordSpend(channelId, 50_000n);

    manager.onBuyerDisconnect(buyerIdentity.peerId);

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    const closeArgs = (manager.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls[0];
    // closeArgs: [signer, channelId, cumulativeAmount, metadata, buyerSig]
    const metadata = closeArgs[3] as string;
    expect(metadata).not.toBe('');
    expect(metadata.startsWith('0x')).toBe(true);
  });

  it('test_onBuyerDisconnect_close_empty_metadata: normalizes empty zero-metadata auth before settling', async () => {
    const channelId = makeChannelId(11);

    // Reserve
    const payload1 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload1, mux);

    // Empty metadata is accepted only when paired with the zero metadata hash;
    // settle params mirror the contract-facing fallback to encoded zero metadata.
    const payload2 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 200_000n });
    payload2.metadata = '';
    payload2.metadataHash = ZERO_METADATA_HASH;
    payload2.spendingAuthSig = await signSpendingAuth(buyerIdentity.wallet, makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR), {
      channelId,
      cumulativeAmount: 200_000n,
      metadataHash: ZERO_METADATA_HASH,
    });
    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, payload2, mux);

    expect(result).toBe('accepted');
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);

    manager.recordSpend(channelId, 50_000n);
    manager.onBuyerDisconnect(buyerIdentity.peerId);

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    const closeArgs = (manager.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(closeArgs[1]).toBe(channelId);
    expect(closeArgs[2]).toBe(200_000n);
    expect(closeArgs[3]).toBe(encodeMetadata(ZERO_METADATA));
    expect(closeArgs[4]).toBe(payload2.spendingAuthSig);
  });

  it('keeps session state when close hits delegated account tx backpressure on disconnect', async () => {
    const channelId = makeChannelId(13);

    const payload1 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload1, mux);

    const payload2 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 200_000n });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload2, mux);
    manager.recordSpend(channelId, 50_000n);

    vi.spyOn(manager.channelsClient, 'close').mockRejectedValue(makeInFlightTxLimitError());

    manager.onBuyerDisconnect(buyerIdentity.peerId);
    while ((manager.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls.length === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    await new Promise<void>((r) => setImmediate(r));

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );
    (manager.channelsClient.close as ReturnType<typeof vi.fn>).mockResolvedValue('0xclose-hash');

    await manager.checkTimeouts();

    expect(manager.channelsClient.close).toHaveBeenCalledTimes(2);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
  });

  it('settleSession suppresses duplicate in-flight close attempts for the same channel', async () => {
    const channelId = makeChannelId(12);

    const payload1 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload1, mux);

    const payload2 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 200_000n });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload2, mux);
    manager.recordSpend(channelId, 50_000n);

    let resolveClose!: (value: string) => void;
    const closePromise = new Promise<string>((resolve) => { resolveClose = resolve; });
    vi.spyOn(manager.channelsClient, 'close').mockReturnValue(closePromise);

    const first = manager.settleSession(buyerIdentity.peerId);
    const second = manager.settleSession(buyerIdentity.peerId);

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    resolveClose('0xclose-hash');
    await Promise.all([first, second]);
  });

  it('records the amount actually submitted when joining an in-flight close', async () => {
    const channelId = makeChannelId(120);

    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);
    const firstAuth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 200_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, firstAuth, mux);

    let resolveClose!: (value: string) => void;
    const closePromise = new Promise<string>((resolve) => { resolveClose = resolve; });
    vi.mocked(manager.channelsClient.close).mockReturnValue(closePromise);

    const first = manager.settleSession(buyerIdentity.peerId);
    expect(manager.channelsClient.close).toHaveBeenCalledWith(
      expect.anything(), channelId, 200_000n, expect.anything(), expect.anything(),
    );

    // A later auth raises the local cumulative while the close is still in flight.
    const laterAuth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 400_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, laterAuth, mux);

    const second = manager.settleSession(buyerIdentity.peerId);
    resolveClose('0xclose-hash');
    await Promise.all([first, second]);

    // The joiner must not claim its own (higher) cumulative was settled — only
    // 200_000 was ever submitted on-chain.
    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    expect(store.getChannel(channelId)!.settledAmount).toBe('200000');
  });

  it('rejects SpendingAuth when cumulative exceeds on-chain deposit', async () => {
    const channelId = makeChannelId(40);

    const payload1 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload1, mux);

    // Accept a SpendingAuth within deposit (reserveMax defaults to 10,000,000)
    const payload2 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 200_000n,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload2, mux);
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);

    // Set reserveMax to 300,000 to simulate a small deposit
    (manager as unknown as { _reserveMax: Map<string, bigint> })._reserveMax.set(channelId, 300_000n);

    // Try to accept a SpendingAuth that exceeds the deposit — should be rejected
    const payload3 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 500_000n,
    });
    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, payload3, mux);
    expect(result).toBe('rejected');

    // Cumulative should remain at the last valid value
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);
  });

  it('accepts SpendingAuth within deposit ceiling', async () => {
    const channelId = makeChannelId(41);

    const payload1 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload1, mux);

    // Accept SpendingAuth within default deposit (10,000,000)
    const payload2 = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 200_000n,
    });
    const result = await manager.handleSpendingAuth(buyerIdentity.peerId, payload2, mux);
    expect(result).toBe('accepted');
    expect(manager.getAcceptedCumulative(channelId)).toBe(200_000n);
  });

  it('test_hasSession: returns true/false correctly', async () => {

    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);

    const channelId = makeChannelId(7);
    const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
    await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux);

    expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
    expect(manager.hasSession('nonexistent-peer')).toBe(false);
  });

  it('checkTimeouts retries the latest SpendingAuth after a disconnect close failure', async () => {
    const channelId = makeChannelId(69);
    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
      deadline: Math.floor(Date.now() / 1000) - 1,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);

    const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 300_000n,
      cumulativeInputTokens: 10n,
      cumulativeOutputTokens: 20n,
      reserveMaxAmount: '1000000',
    });
    manager.recordSpend(channelId, 300_000n, { inputTokens: 10, outputTokens: 20 });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);

    const closeSpy = manager.channelsClient.close as ReturnType<typeof vi.fn>;
    closeSpy.mockRejectedValueOnce(new Error('estimate failed')).mockResolvedValue('0xclose-hash');

    manager.onBuyerDisconnect(buyerIdentity.peerId);
    while (closeSpy.mock.calls.length === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    await new Promise<void>((r) => setImmediate(r));

    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
    expect(manager.getAcceptedCumulative(channelId)).toBe(300_000n);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );

    await manager.checkTimeouts();

    expect(closeSpy).toHaveBeenCalledTimes(2);
    const retryArgs = closeSpy.mock.calls[1]!;
    expect(retryArgs[1]).toBe(channelId);
    expect(retryArgs[2]).toBe(300_000n);
    expect(retryArgs[3]).toBe(auth.metadata);
    expect(retryArgs[4]).toBe(auth.spendingAuthSig);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(store.getChannel(channelId)!.settledAmount).toBe('300000');
  });

  it('stops retrying and persists timeout after signed close retries are exhausted', async () => {
    const channelId = makeChannelId(76);
    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);

    const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      cumulativeAmount: 300_000n,
      reserveMaxAmount: '1000000',
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
    manager.recordSpend(channelId, 300_000n);

    const closeSpy = manager.channelsClient.close as ReturnType<typeof vi.fn>;
    closeSpy.mockRejectedValue(new Error('execution reverted: InvalidSignature'));

    await manager.settleSession(buyerIdentity.peerId);
    await manager.settleSession(buyerIdentity.peerId);
    await manager.settleSession(buyerIdentity.peerId);
    await manager.settleSession(buyerIdentity.peerId);

    expect(closeSpy).toHaveBeenCalledTimes(3);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.TIMEOUT);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);

    const restarted = new SellerPaymentManager(sellerIdentity, {
      rpcUrl: 'http://127.0.0.1:8545',
      channelsContractAddress: CONTRACT_ADDR,
      chainId: CHAIN_ID,
      dataDir: tempDir,
    }, store);
    const restartedCloseSpy = vi.spyOn(restarted.channelsClient, 'close').mockResolvedValue('0xclose-hash');

    await restarted.checkTimeouts();

    expect(restarted.hasSession(buyerIdentity.peerId)).toBe(false);
    expect(restartedCloseSpy).not.toHaveBeenCalled();
  });

  it('checkTimeouts closes zombie channels on-chain without a SpendingAuth', async () => {
    const channelId = makeChannelId(70);
    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
      deadline: Math.floor(Date.now() / 1000) - 1,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);
    manager.onBuyerDisconnect(buyerIdentity.peerId);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );

    await manager.checkTimeouts();

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    const closeArgs = (manager.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(closeArgs[1]).toBe(channelId);
    expect(closeArgs[2]).toBe(0n);
    expect(closeArgs[3]).toBe('0x');
    expect(closeArgs[4]).toBe('0x');
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
  });

  it('checkTimeouts closes hydrated zombie channels after restart', async () => {
    const channelId = makeChannelId(71);
    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
      deadline: Math.floor(Date.now() / 1000) - 1,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);

    const restarted = new SellerPaymentManager(sellerIdentity, {
      rpcUrl: 'http://127.0.0.1:8545',
      channelsContractAddress: CONTRACT_ADDR,
      chainId: CHAIN_ID,
      dataDir: tempDir,
    }, store);
    vi.spyOn(restarted.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );
    vi.spyOn(restarted.channelsClient, 'close').mockResolvedValue('0xclose-hash');

    expect(restarted.hasSession(buyerIdentity.peerId)).toBe(true);

    await restarted.checkTimeouts();

    expect(restarted.channelsClient.close).toHaveBeenCalledOnce();
    const closeArgs = (restarted.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(closeArgs[1]).toBe(channelId);
    expect(closeArgs[2]).toBe(0n);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(restarted.hasSession(buyerIdentity.peerId)).toBe(false);
  });

  it('checkTimeouts retries zombie close failures without local eviction', async () => {
    const channelId = makeChannelId(72);
    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
      deadline: Math.floor(Date.now() / 1000) - 1,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);
    manager.onBuyerDisconnect(buyerIdentity.peerId);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );
    vi.spyOn(manager.channelsClient, 'close').mockRejectedValue(new Error('estimate failed'));

    await manager.checkTimeouts();

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
  });

  it('checkTimeouts keeps retrying zombie close when delegated account tx backpressure persists', async () => {
    const channelId = makeChannelId(75);
    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
      deadline: Math.floor(Date.now() / 1000) - 1,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);
    manager.onBuyerDisconnect(buyerIdentity.peerId);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );
    vi.spyOn(manager.channelsClient, 'close').mockRejectedValue(makeInFlightTxLimitError());

    await manager.checkTimeouts();
    await manager.checkTimeouts();
    await manager.checkTimeouts();
    await manager.checkTimeouts();

    expect(manager.channelsClient.close).toHaveBeenCalledTimes(4);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
  });

  it('checkTimeouts evicts zombie channels after close retries are exhausted', async () => {
    const channelId = makeChannelId(73);
    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
      deadline: Math.floor(Date.now() / 1000) - 1,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);
    manager.onBuyerDisconnect(buyerIdentity.peerId);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );
    vi.spyOn(manager.channelsClient, 'close').mockRejectedValue(new Error('estimate failed'));

    await manager.checkTimeouts();
    await manager.checkTimeouts();
    await manager.checkTimeouts();
    await manager.checkTimeouts();

    expect(manager.channelsClient.close).toHaveBeenCalledTimes(3);
    expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.TIMEOUT);
    expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
  });

  it('checkTimeouts deduplicates concurrent zombie close attempts', async () => {
    const channelId = makeChannelId(74);
    const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
      isReserve: true,
      reserveMaxAmount: '1000000',
      deadline: Math.floor(Date.now() / 1000) - 1,
    });
    await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);
    manager.onBuyerDisconnect(buyerIdentity.peerId);

    vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
      makeOnChainChannel(buyerIdentity, sellerIdentity, {
        deposit: 1_000_000n,
        settled: 0n,
        status: 1,
      }),
    );
    let resolveClose!: (value: string) => void;
    const closePromise = new Promise<string>((resolve) => { resolveClose = resolve; });
    vi.spyOn(manager.channelsClient, 'close').mockReturnValue(closePromise);

    const first = manager.checkTimeouts();
    while ((manager.channelsClient.close as ReturnType<typeof vi.fn>).mock.calls.length === 0) {
      await new Promise<void>((r) => setImmediate(r));
    }
    const second = manager.checkTimeouts();

    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
    resolveClose('0xclose-hash');
    await Promise.all([first, second]);
    expect(manager.channelsClient.close).toHaveBeenCalledOnce();
  });

  describe('timed-out channel close retry', () => {
    const AUTH_SIG = storedSig('aa');

    function storeTimedOutChannel(channelId: string): void {
      const now = Date.now();
      store.upsertChannel({
        sessionId: channelId,
        peerId: buyerIdentity.peerId,
        role: CHANNEL_ROLE.SELLER,
        sellerEvmAddr: sellerIdentity.wallet.address,
        buyerEvmAddr: buyerIdentity.wallet.address,
        nonce: 0,
        authMax: '600000',
        deadline: Math.floor(now / 1000) + 3600,
        previousSessionId: '0x' + '00'.repeat(32),
        previousConsumption: '1000000',
        tokensDelivered: '600000',
        requestCount: 3,
        reservedAt: now,
        settledAt: null,
        settledAmount: null,
        status: CHANNEL_STATUS.TIMEOUT,
        latestBuyerSig: null,
        latestSpendingAuthSig: AUTH_SIG,
        latestMetadata: '0x1234',
        createdAt: now,
        updatedAt: now,
      });
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A new manager over the same store, as after a seller restart. */
    function restartManager(): SellerPaymentManager {
      return new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
      }, store);
    }

    async function nextRetryPass(): Promise<void> {
      vi.setSystemTime(Date.now() + TIMED_OUT_CLOSE_RETRY_INTERVAL_MS);
      await manager.checkTimeouts();
    }

    it('retries a channel still open on-chain with the latest auth, then closes at the settled amount', async () => {
      const channelId = makeChannelId(90);
      storeTimedOutChannel(channelId);
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 1_000_000n, settled: 500_000n, status: 1 }),
      );
      const close = vi.spyOn(manager.channelsClient, 'close').mockRejectedValue(new Error('estimate failed'));

      await manager.checkTimeouts();
      await manager.checkTimeouts();
      expect(close).toHaveBeenCalledOnce();

      for (let i = 1; i < 6; i++) await nextRetryPass();
      expect(close).toHaveBeenCalledTimes(6);
      for (const call of close.mock.calls) {
        expect(call.slice(1)).toEqual([channelId, 600_000n, '0x1234', AUTH_SIG]);
      }
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.TIMEOUT);

      close.mockResolvedValue('0xclose-hash');
      await nextRetryPass();
      expect(close).toHaveBeenLastCalledWith(expect.anything(), channelId, 500_000n, '0x', '0x');
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
      expect(store.getChannel(channelId)!.settledAmount).toBe('500000');
    });

    it('marks a channel settled once it is settled on-chain', async () => {
      const channelId = makeChannelId(91);
      storeTimedOutChannel(channelId);
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 700_000n, status: 2 }),
      );

      await manager.checkTimeouts();

      expect(manager.channelsClient.close).not.toHaveBeenCalled();
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
      expect(store.getChannel(channelId)!.settledAmount).toBe('700000');
    });

    it('does not let withdrawn channels fill the retry batch', async () => {
      const withdrawn = Array.from({ length: 20 }, (_, i) => makeChannelId(100 + i));
      for (const channelId of withdrawn) {
        storeTimedOutChannel(channelId);
        vi.setSystemTime(Date.now() + 1);
      }
      const openChannelId = makeChannelId(130);
      storeTimedOutChannel(openChannelId);
      vi.spyOn(manager.channelsClient, 'getSession').mockImplementation(async (channelId: string) =>
        makeOnChainChannel(buyerIdentity, sellerIdentity, channelId === openChannelId
          ? { deposit: 1_000_000n, settled: 500_000n, status: 1 }
          : { status: 3 }),
      );
      const close = vi.spyOn(manager.channelsClient, 'close');

      await manager.checkTimeouts();
      expect(close).not.toHaveBeenCalled();

      await nextRetryPass();
      expect(close).toHaveBeenCalledWith(expect.anything(), openChannelId, 600_000n, '0x1234', AUTH_SIG);
      expect(store.getChannel(openChannelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    });

    it('reports a channel the buyer withdrew as ended', async () => {
      const channelId = makeChannelId(93);
      storeTimedOutChannel(channelId);
      const onChannelEnded = vi.fn();
      const withListener = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
        onChannelEnded,
      }, store);
      vi.spyOn(withListener.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 300_000n, status: 3 }),
      );

      await withListener.checkTimeouts();
      vi.setSystemTime(Date.now() + TIMED_OUT_CLOSE_RETRY_INTERVAL_MS);
      await withListener.checkTimeouts();

      await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledWith(channelId, CONTRACT_ADDR, null, null));
      expect(onChannelEnded).toHaveBeenCalledOnce();
    });

    it('reports its own close too, with the latest auth when it carries a worker tail, and calls again when the listener asks', async () => {
      const channelId = makeChannelId(94);
      storeTimedOutChannel(channelId);
      const tail = appendWorkerTail(encodeMetadata(ZERO_METADATA), [{ worker: '0x' + '77'.repeat(20), cumulativeAmount: 400_000n }]);
      store.upsertChannel({ ...store.getChannel(channelId)!, latestMetadata: tail });
      store.addChannelWorker(channelId, '0x' + '77'.repeat(20));
      const callAgainAt = Date.now() + 7 * 24 * 3_600_000;
      const onChannelEnded = vi.fn<NonNullable<SellerPaymentConfig['onChannelEnded']>>()
        .mockResolvedValueOnce(callAgainAt)
        .mockResolvedValue(undefined);
      const withListener = (): SellerPaymentManager => new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
        onChannelEnded,
      }, store);
      const mgr = withListener();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 1_000_000n, settled: 500_000n, status: 1 }),
      );
      const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');

      await mgr.checkTimeouts();
      expect(close).toHaveBeenCalledWith(expect.anything(), channelId, 600_000n, tail, AUTH_SIG);
      await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledWith(
        channelId, CONTRACT_ADDR, { cumulativeAmount: 600_000n, metadata: tail, signature: AUTH_SIG }, null,
      ));
      // Kept for the time it asked for, not counted as a failure.
      await vi.waitFor(() => expect(store.getDueEndedChannelNotices(callAgainAt - 1, 10)).toEqual([]));
      expect(store.getDueEndedChannelNotices(callAgainAt, 10)).toEqual([expect.objectContaining({ sessionId: channelId, failures: 0 })]);

      await mgr.checkTimeouts();
      expect(onChannelEnded).toHaveBeenCalledOnce();

      // Due then, also for a restarted seller.
      vi.setSystemTime(callAgainAt);
      await withListener().checkTimeouts();
      await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(store.countEndedChannelNotices()).toBe(0));
    });

    it('passes on no stored tail its worker admission would refuse, since the pool pays held tails whatever their amount', async () => {
      const worker = '0x' + '77'.repeat(20);
      const cases: Array<[number, Array<{ worker: string; cumulativeAmount: bigint }>, boolean]> = [
        // A worker never recorded serving the channel (as on a one-off channel, which no worker serves).
        [96, [{ worker, cumulativeAmount: 400_000n }], false],
        // More attributed than the auth signs (600000).
        [97, [{ worker, cumulativeAmount: 700_000n }], true],
      ];
      for (const [seed, entries, recorded] of cases) {
        const channelId = makeChannelId(seed);
        storeTimedOutChannel(channelId);
        const tail = appendWorkerTail(encodeMetadata(ZERO_METADATA), entries);
        store.upsertChannel({ ...store.getChannel(channelId)!, latestMetadata: tail });
        if (recorded) store.addChannelWorker(channelId, worker);
        const onChannelEnded = vi.fn();
        const mgr = new SellerPaymentManager(sellerIdentity, {
          rpcUrl: 'http://127.0.0.1:8545',
          channelsContractAddress: CONTRACT_ADDR,
          chainId: CHAIN_ID,
          dataDir: tempDir,
          onChannelEnded,
        }, store);
        vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
          makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 700_000n, status: 2 }),
        );

        await mgr.checkTimeouts();

        await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledWith(channelId, CONTRACT_ADDR, null, null));
      }
    });

    it('reports its own close with no auth when the latest one carries no worker tail', async () => {
      const channelId = makeChannelId(95);
      storeTimedOutChannel(channelId);
      const onChannelEnded = vi.fn();
      const mgr = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
        onChannelEnded,
      }, store);
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 700_000n, status: 2 }),
      );

      await mgr.checkTimeouts();

      await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledWith(channelId, CONTRACT_ADDR, null, null));
      expect(store.getChannel(channelId)!.settledAmount).toBe('700000');
      await vi.waitFor(() => expect(store.countEndedChannelNotices()).toBe(0));
    });

    it('records a channel the buyer already withdrew and stops reading it, also after a restart', async () => {
      const channelId = makeChannelId(92);
      storeTimedOutChannel(channelId);
      const getSession = vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 300_000n, status: 3 }),
      );

      await manager.checkTimeouts();
      await nextRetryPass();
      expect(getSession).toHaveBeenCalledOnce();
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.TIMEOUT);
      expect(store.getChannel(channelId)!.settledAmount).toBe('300000');

      const restarted = restartManager();
      const restartedGetSession = vi.spyOn(restarted.channelsClient, 'getSession');
      await restarted.checkTimeouts();
      expect(restartedGetSession).not.toHaveBeenCalled();
      expect(manager.channelsClient.close).not.toHaveBeenCalled();
    });

    it('keeps retrying a channel still open on-chain after more than a day and a restart', async () => {
      const channelId = makeChannelId(93);
      storeTimedOutChannel(channelId);
      vi.setSystemTime(Date.now() + 3 * 24 * 60 * 60_000);

      const restarted = restartManager();
      vi.spyOn(restarted.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 1_000_000n, settled: 500_000n, status: 1 }),
      );
      const close = vi.spyOn(restarted.channelsClient, 'close').mockResolvedValue('0xclose-hash');
      await restarted.checkTimeouts();

      expect(close).toHaveBeenCalledWith(expect.anything(), channelId, 600_000n, '0x1234', AUTH_SIG);
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    });
  });

  it('test_getPaymentRequirements: returns payment requirements payload', () => {
    const req = manager.getPaymentRequirements('test-req-1');
    expect(req).not.toBeNull();
    expect(req.suggestedAmount).toBe('1000000');
    expect(req.requestId).toBe('test-req-1');
    expect(req.minBudgetPerRequest).toBeDefined();
  });

  it('test_getPaymentRequirements_includes_requestId: correlates with the triggering request', () => {
    const req1 = manager.getPaymentRequirements('req-aaa');
    const req2 = manager.getPaymentRequirements('req-bbb');
    expect(req1.requestId).toBe('req-aaa');
    expect(req2.requestId).toBe('req-bbb');
  });

  describe('one-off channels that earn nothing', () => {
    const UNPAID_LIMIT = 16;
    const plan = { openingReserveAmount: '800000', requiredCumulativeAmount: '0', requestCost: '800000' };

    /** Offer a channel and open it, as a buyer that then never sends its create. */
    async function openUnusedChannel(buyer: Identity, n: number) {
      const requestId = `video-${n}`;
      manager.registerOneOffPlan(buyer.peerId, requestId, plan);
      const channelId = makeChannelId(n);
      const auth = await buildSpendingAuth(buyer, sellerIdentity, channelId, { isReserve: true, salt: channelId, reserveMaxAmount: plan.requestCost });
      return manager.handleSpendingAuth(buyer.peerId, { ...auth, oneOffRequestId: requestId }, mux);
    }

    it('holds back only the buyer whose own jobs are uncollected, never another buyer', async () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) {
        await openUnusedChannel(buyerIdentity, n);
        expect(manager.claimOneOffChannel(makeChannelId(n))).toBe(true);
        manager.markOneOffCreateAccepted(makeChannelId(n));
      }
      expect(manager.videoJobHold(buyerIdentity.peerId, 'next')?.code).toBe('video_jobs_open_limit');

      const otherBuyer = createTestIdentity();
      expect(manager.videoJobHold(otherBuyer.peerId, 'next')).toBeNull();
      expect(manager.oneOffRetryAfterSeconds(otherBuyer.peerId, 'next')).toBeNull();
    });

    it('counts a channel the buyer opens and never uses', async () => {
      const outcomes: string[] = [];
      for (let n = 1; n <= UNPAID_LIMIT + 3; n += 1) outcomes.push(await openUnusedChannel(buyerIdentity, n));

      expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(UNPAID_LIMIT);
      expect(outcomes.slice(UNPAID_LIMIT)).toEqual(['rejected', 'rejected', 'rejected']);
    });

    it('opens none once draining, but still takes the auth for one already open', async () => {
      await openUnusedChannel(buyerIdentity, 1);
      manager.beginDrain();

      expect(await openUnusedChannel(buyerIdentity, 2)).toBe('rejected');
      expect(manager.channelsClient.reserve).toHaveBeenCalledOnce();
      const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, makeChannelId(1), { cumulativeAmount: 800_000n });
      // Not before its video was charged.
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('rejected');
      manager.markOneOffCreateAccepted(makeChannelId(1));
      manager.recordSpend(makeChannelId(1), 800_000n);
      expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
    });

    it('waits during drain for the signature of a video just delivered, not for the close it pays for', async () => {
      const channelId = makeChannelId(1);
      await openUnusedChannel(buyerIdentity, 1);
      manager.claimOneOffChannel(channelId);
      manager.markOneOffCreateAccepted(channelId);
      manager.recordSpend(channelId, 800_000n);
      vi.mocked(manager.channelsClient.close).mockImplementation(() => new Promise(() => {}));
      manager.beginDrain();
      let drained = false;
      void manager.drainPendingPayments(60_000).then(() => { drained = true; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(drained).toBe(false);

      void manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 800_000n }), mux);
      await vi.waitFor(() => expect(manager.channelsClient.close).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(drained).toBe(true);
      expect(store.getChannel(channelId)?.authMax).toBe('800000');
    });

    it('gives a stop a bounded wait for the close of an unused channel, but none for a paid one', async () => {
      const [unused, paid] = [makeChannelId(1), makeChannelId(2)];
      for (const n of [1, 2]) await openUnusedChannel(buyerIdentity, n);
      manager.claimOneOffChannel(paid);
      manager.markOneOffCreateAccepted(paid);
      manager.recordSpend(paid, 800_000n);
      const mine = new Map<string, () => void>();
      vi.mocked(manager.channelsClient.close).mockImplementation((_signer, channelId) => new Promise((resolve) => { mine.set(channelId, () => resolve('0xclose')); }));
      void manager.handleSpendingAuth(buyerIdentity.peerId, await buildSpendingAuth(buyerIdentity, sellerIdentity, paid, { cumulativeAmount: 800_000n }), mux);
      void manager.closeOneOffChannel(unused, 'seller shutting down');
      await vi.waitFor(() => expect(mine.size).toBe(2));

      expect(await manager.waitForUnusedOneOffCloses(20)).toBe(false);
      const waiting = manager.waitForUnusedOneOffCloses(1_000);
      mine.get(unused)!();
      expect(await waiting).toBe(true);
      // Recorded by then: the store may close now.
      expect(store.getChannel(unused)).toMatchObject({ status: 'settled', settledAmount: '0' });
      expect(store.getChannel(paid)?.status).toBe('active');
    });

    it('does not count a reserve that fails: nothing was opened or paid for', async () => {
      vi.mocked(manager.channelsClient.reserve).mockRejectedValue(new Error('execution reverted: InsufficientBalance'));

      for (let n = 1; n <= UNPAID_LIMIT + 3; n += 1) expect(await openUnusedChannel(buyerIdentity, n)).toBe('rejected');

      expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(UNPAID_LIMIT + 3);
      expect(manager.oneOffRetryAfterSeconds(buyerIdentity.peerId, 'next')).toBeNull();
    });

    it('holds back only the buyer at the limit', async () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) await openUnusedChannel(buyerIdentity, n);

      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeGreaterThan(0);
      expect(manager.registerOneOffPlan(createTestIdentity().peerId, 'next', plan)).toBeNull();
    });

    it('does not count another buyer\'s offers', () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) expect(manager.registerOneOffPlan(buyerIdentity.peerId, `video-${n}`, plan)).toBeNull();

      expect(manager.registerOneOffPlan(createTestIdentity().peerId, 'next', plan)).toBeNull();
    });

    it('counts an offer the buyer has not answered, once per request', async () => {
      for (let n = 1; n < UNPAID_LIMIT; n += 1) await openUnusedChannel(buyerIdentity, n);

      // Asking again for the same create is the same offer.
      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'last', plan)).toBeNull();
      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'last', plan)).toBeNull();
      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'another', plan)).toBe(5);
    });

    it('stops counting an offer once it expires', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        for (let n = 1; n <= UNPAID_LIMIT; n += 1) expect(manager.registerOneOffPlan(buyerIdentity.peerId, `video-${n}`, plan)).toBeNull();
        expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBe(5);

        vi.setSystemTime(Date.now() + 2 * 60_000);

        expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeNull();
      } finally { vi.useRealTimers(); }
    });

    it('stops counting a channel once its create is accepted', async () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) await openUnusedChannel(buyerIdentity, n);
      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBe(5);

      manager.markOneOffCreateAccepted(makeChannelId(1));

      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeNull();
    });

    /** Open channels and have the buyer sign `amount` on each, then close them at it. */
    /** Channels the chain shows ended with `amount` settled. */
    async function closeChannelsAt(amount: bigint, count: number) {
      for (let n = 1; n <= count; n += 1) await openUnusedChannel(buyerIdentity, n);
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2, settled: amount }));
      await manager.checkTimeouts();
      expect(store.getChannel(makeChannelId(count))).toMatchObject({ status: CHANNEL_STATUS.SETTLED, settledAmount: amount.toString() });
    }

    it('counts a channel closed at a dust amount: it did not pay for its gas', async () => {
      await closeChannelsAt(1n, UNPAID_LIMIT);

      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeGreaterThan(0);
    });

    it('does not count a channel that earned enough to pay for its gas', async () => {
      await closeChannelsAt(10_000n, UNPAID_LIMIT);

      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeNull();
    });

    it('counts a channel the buyer closes itself through requestClose', async () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) {
        await openUnusedChannel(buyerIdentity, n);
        await manager.handleCloseRequested(makeChannelId(n));
      }

      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeGreaterThan(0);
    });

    it('counts a channel the chain shows ended having earned nothing, only once', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        for (let n = 1; n <= UNPAID_LIMIT; n += 1) await openUnusedChannel(buyerIdentity, n);
        vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2, settled: 0n }));

        await manager.checkTimeouts();

        expect(manager.isOneOffChannel(makeChannelId(1))).toBe(false);
        // Counted as ended, no longer as undecided: the wait is the first one, and it ends.
        expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBe(60);
        // A part of a second is rounded up, so a buyer that waits as told is not refused.
        vi.setSystemTime(Date.now() + 1);
        expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBe(60);
        vi.setSystemTime(Date.now() + 59_999);
        expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeNull();
      } finally { vi.useRealTimers(); }
    });

    it('offers one channel at a time once the wait has passed, however long ago', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        for (let n = 1; n <= UNPAID_LIMIT; n += 1) {
          await openUnusedChannel(buyerIdentity, n);
          await manager.closeOneOffChannel(makeChannelId(n), 'video not accepted');
        }
        vi.setSystemTime(Date.now() + 60 * 60_000);

        expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'probe', plan)).toBeNull();
        expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'second', plan)).toBe(5);
      } finally { vi.useRealTimers(); }
    });

    it('adds the channels that ended unpaid to those still undecided', async () => {
      for (let n = 1; n < UNPAID_LIMIT; n += 1) {
        await openUnusedChannel(buyerIdentity, n);
        await manager.closeOneOffChannel(makeChannelId(n), 'video not accepted');
      }

      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'last', plan)).toBeNull();
      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'another', plan)).toBe(5);
    });

    it('does not count a channel the chain shows paid, even if its close was never recorded here', async () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) await openUnusedChannel(buyerIdentity, n);
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2, settled: 500_000n }));

      await manager.checkTimeouts();

      expect(manager.isOneOffChannel(makeChannelId(1))).toBe(false);
      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeNull();
    });

    it('counts a channel while its reserve is still mining', async () => {
      for (let n = 1; n < UNPAID_LIMIT; n += 1) await openUnusedChannel(buyerIdentity, n);
      let mined!: (hash: string) => void;
      vi.mocked(manager.channelsClient.reserve).mockImplementationOnce(() => new Promise<string>((resolve) => { mined = resolve; }));

      const opening = openUnusedChannel(buyerIdentity, UNPAID_LIMIT);
      await vi.waitFor(() => expect(manager.channelsClient.reserve).toHaveBeenCalledTimes(UNPAID_LIMIT));

      expect(manager.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBe(5);
      mined('0xreserve-hash');
      expect(await opening).toBe('reserved');
    });

    it('counts running jobs after a restart only as uncollected jobs, up to the limit', async () => {
      for (let n = 1; n < UNPAID_LIMIT; n += 1) {
        await openUnusedChannel(buyerIdentity, n);
        expect(manager.claimOneOffChannel(makeChannelId(n))).toBe(true);
      }
      const restart = () => new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:8545', channelsContractAddress: CONTRACT_ADDR, chainId: CHAIN_ID, dataDir: tempDir,
      }, store);

      const first = restart();
      expect(first.videoJobHold(buyerIdentity.peerId, 'next')).toBeNull();
      expect(first.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeNull();

      await openUnusedChannel(buyerIdentity, UNPAID_LIMIT);
      expect(manager.claimOneOffChannel(makeChannelId(UNPAID_LIMIT))).toBe(true);
      const hold = restart().videoJobHold(buyerIdentity.peerId, 'next');
      expect(hold).toMatchObject({ code: 'video_jobs_open_limit', retryAfterSeconds: 5, limit: UNPAID_LIMIT });
      expect([...hold!.channelIds].sort()).toEqual(Array.from({ length: UNPAID_LIMIT }, (_, index) => makeChannelId(index + 1)).sort());
    });

    it('still counts a channel opened before a restart whose create never started', async () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) await openUnusedChannel(buyerIdentity, n);

      const restarted = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:8545', channelsContractAddress: CONTRACT_ADDR, chainId: CHAIN_ID, dataDir: tempDir,
      }, store);

      expect(restarted.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeGreaterThan(0);
    });

    it('still counts channels that ended unpaid after a restart', async () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) {
        await openUnusedChannel(buyerIdentity, n);
        await manager.closeOneOffChannel(makeChannelId(n), 'request never started');
      }

      const restarted = new SellerPaymentManager(sellerIdentity, {
        rpcUrl: 'http://127.0.0.1:8545', channelsContractAddress: CONTRACT_ADDR, chainId: CHAIN_ID, dataDir: tempDir,
      }, store);

      expect(restarted.registerOneOffPlan(buyerIdentity.peerId, 'next', plan)).toBeGreaterThan(0);
    });

    it('offers no plan to a held-back buyer, so an auth for it opens nothing', async () => {
      for (let n = 1; n <= UNPAID_LIMIT; n += 1) await openUnusedChannel(buyerIdentity, n);
      vi.mocked(manager.channelsClient.reserve).mockClear();

      expect(await openUnusedChannel(buyerIdentity, UNPAID_LIMIT + 1)).toBe('rejected');

      expect(manager.channelsClient.reserve).not.toHaveBeenCalled();
    });
  });

  describe('validateHydratedChannels', () => {
    function seedChannel(
      channelStore: ChannelStore,
      channelId: string,
      buyer: Identity,
      seller: Identity,
      opts: Partial<StoredChannel> = {},
    ): StoredChannel {
      const now = Date.now();
      const channel: StoredChannel = {
        sessionId: channelId,
        peerId: buyer.peerId,
        role: CHANNEL_ROLE.SELLER,
        sellerEvmAddr: seller.wallet.address,
        buyerEvmAddr: buyer.wallet.address,
        nonce: 0,
        authMax: '1000000',
        previousConsumption: '2000000',
        tokensDelivered: '500000',
        deadline: Math.floor(now / 1000) + 3600,
        previousSessionId: '',
        requestCount: 0,
        reservedAt: now,
        settledAt: null,
        settledAmount: null,
        status: CHANNEL_STATUS.ACTIVE,
        latestBuyerSig: storedSig('de'),
        latestSpendingAuthSig: storedSig('de'),
        latestMetadata: null,
        createdAt: now,
        updatedAt: now,
        ...opts,
      };
      channelStore.upsertChannel(channel);
      return channel;
    }

    const ZERO_CHANNEL = {
      buyer: '0x0000000000000000000000000000000000000000',
      seller: '0x0000000000000000000000000000000000000000',
      deposit: 0n,
      settled: 0n,
      metadataHash: ZERO_METADATA_HASH,
      deadline: 0n,
      settledAt: 0n,
      closeRequestedAt: 0n,
      status: 0,
    };

    function makeFreshManager(overrides: Partial<SellerPaymentConfig> = {}) {
      const config: SellerPaymentConfig = {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
        ...overrides,
      };
      return new SellerPaymentManager(sellerIdentity, config, store);
    }

    it('closes with the v4 zero metadata a stored auth without metadata bytes was signed over', async () => {
      const channelId = makeChannelId(40);
      // Stored before the seller kept the bytes of an auth sent without metadata.
      const zeroV4 = encodeMetadataV4(0n, 0n, 0n);
      const sig = await signSpendingAuth(buyerIdentity.wallet, makeChannelsDomain(CHAIN_ID, CONTRACT_ADDR), {
        channelId, cumulativeAmount: 1_000_000n, metadataHash: keccak256(zeroV4),
      });
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, { latestSpendingAuthSig: sig, latestMetadata: null });

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 0n }));
      const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
      await mgr.validateHydratedChannels();
      expect(store.getChannel(channelId)!.latestMetadata).toBe(zeroV4);

      await mgr.settleSession(buyerIdentity.peerId);

      expect(close).toHaveBeenCalled();
      const [, closedChannel, amount, metadata, closeSig] = close.mock.calls[0]!;
      expect([closedChannel, amount, metadata, closeSig]).toEqual([channelId, 1_000_000n, zeroV4, sig]);
    });

    const probeTimeout = () => Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
    /** The facade probe's eth_call, timing out until a test lets the RPC answer. */
    function mockTimedOutProbe() {
      return vi.spyOn(AbstractProvider.prototype, 'call').mockRejectedValue(probeTimeout());
    }

    describe('a stored v4 auth without metadata bytes on a channels contract at a custom address', () => {
      // A direct AntseedChannels deployment that is in no chain config: whether
      // it is a seller facade is known only from the probe.
      const CUSTOM_ADDR = '0x' + 'c5'.repeat(20);
      // `0x`: the contract has no channelsAddress(), so it is no facade.
      const noFacade = '0x';
      /** The close a periodic pass starts runs in the background once no request is being served: wait for it to end. */
      const closeFinished = async (mgr: SellerPaymentManager, channelId: string) => { await mgr['_idleCloses'].get(channelId); };
      const closeRequested = () => ({ closeRequestedAt: BigInt(Math.floor(Date.now() / 1000)) });
      let probe: ReturnType<typeof mockTimedOutProbe>;
      beforeEach(() => { probe = mockTimedOutProbe(); });
      afterEach(() => { probe.mockRestore(); });

      async function startSeller(
        channelId: string,
        onChain: Record<string, unknown> = {},
        stored: Partial<StoredChannel> = {},
        beforeStart: (mgr: SellerPaymentManager) => void = () => {},
      ) {
        const zeroV4 = encodeMetadataV4(0n, 0n, 0n);
        const sig = await signSpendingAuth(buyerIdentity.wallet, makeChannelsDomain(CHAIN_ID, CUSTOM_ADDR), {
          channelId, cumulativeAmount: 1_000_000n, metadataHash: keccak256(zeroV4),
        });
        seedChannel(store, channelId, buyerIdentity, sellerIdentity, { latestSpendingAuthSig: sig, latestMetadata: null, ...stored });
        const mgr = makeFreshManager({ channelsContractAddress: CUSTOM_ADDR });
        vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 0n, ...onChain }));
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
        beforeStart(mgr);
        await mgr.validateHydratedChannels();
        return { mgr, close, sig, zeroV4 };
      }

      it('closes with the v4 bytes once the RPC answers after a startup probe timeout', async () => {
        probe.mockRejectedValueOnce(probeTimeout()).mockResolvedValue(noFacade);
        const channelId = makeChannelId(41);
        const { mgr, close, sig, zeroV4 } = await startSeller(channelId);
        // Startup could not tell which bytes the auth was signed over.
        expect(store.getChannel(channelId)!.latestMetadata).toBeNull();

        await mgr.settleSession(buyerIdentity.peerId);

        expect(close).toHaveBeenCalledTimes(1);
        const [, closedChannel, amount, metadata, closeSig] = close.mock.calls[0]!;
        expect([closedChannel, amount, metadata, closeSig]).toEqual([channelId, 1_000_000n, zeroV4, sig]);
        expect(store.getChannel(channelId)!.latestMetadata).toBe(zeroV4);
      });

      it('defers the close while the probe still fails, without counting a failed attempt', async () => {
        const channelId = makeChannelId(42);
        const { mgr, close, sig, zeroV4 } = await startSeller(channelId);

        // More passes than the close attempts a channel gets (MAX_CLOSE_RETRIES, 3).
        for (let attempt = 0; attempt < 4; attempt += 1) {
          await mgr.settleSession(buyerIdentity.peerId);
        }
        expect(close).not.toHaveBeenCalled();
        expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);

        probe.mockResolvedValue(noFacade);
        await mgr.settleSession(buyerIdentity.peerId);

        expect(close).toHaveBeenCalledTimes(1);
        const [, , amount, metadata, closeSig] = close.mock.calls[0]!;
        expect([amount, metadata, closeSig]).toEqual([1_000_000n, zeroV4, sig]);
      });

      it('settles with the v4 bytes once the RPC answers after a startup probe timeout', async () => {
        probe.mockRejectedValueOnce(probeTimeout()).mockResolvedValue(noFacade);
        const channelId = makeChannelId(43);
        const { mgr, sig, zeroV4 } = await startSeller(channelId);
        const settle = vi.spyOn(mgr.channelsClient, 'settle').mockResolvedValue('0xsettle-hash');

        await mgr.settleSession(buyerIdentity.peerId, { settleOnly: true });

        expect(settle).toHaveBeenCalledTimes(1);
        const [, , amount, metadata, settleSig] = settle.mock.calls[0]!;
        expect([amount, metadata, settleSig]).toEqual([1_000_000n, zeroV4, sig]);
      });

      it('closes a channel its buyer asked to close while the seller was offline on the next periodic pass after the RPC answers', async () => {
        // Startup sees the on-chain close request during the probe outage;
        // the event poller starts at the current block and never replays it.
        const channelId = makeChannelId(44);
        const { mgr, close, sig, zeroV4 } = await startSeller(channelId, {
          closeRequestedAt: BigInt(Math.floor(Date.now() / 1000)),
        });
        expect(close).not.toHaveBeenCalled();
        expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);

        // Still down: the next pass closes nothing, and the channel stays.
        await mgr.checkTimeouts();
        await closeFinished(mgr, channelId);
        expect(close).not.toHaveBeenCalled();
        expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);

        // The channel was just active, so no idle timer would close it yet.
        probe.mockResolvedValue(noFacade);
        await mgr.checkTimeouts();
        await closeFinished(mgr, channelId);

        expect(close).toHaveBeenCalledTimes(1);
        const [, closedChannel, amount, metadata, closeSig] = close.mock.calls[0]!;
        expect([closedChannel, amount, metadata, closeSig]).toEqual([channelId, 1_000_000n, zeroV4, sig]);
        expect(mgr.hasSession(buyerIdentity.peerId)).toBe(false);
      });

      it('retries a close request whose close transaction failed after the RPC answered, on the next periodic pass', async () => {
        const channelId = makeChannelId(45);
        const { mgr, close, sig, zeroV4 } = await startSeller(channelId, {
          closeRequestedAt: BigInt(Math.floor(Date.now() / 1000)),
        });
        probe.mockResolvedValue(noFacade);
        close.mockRejectedValueOnce(new Error('replacement transaction underpriced'));

        // The first pass after recovery submits, and the transaction fails.
        await mgr.checkTimeouts();
        await closeFinished(mgr, channelId);
        expect(close).toHaveBeenCalledTimes(1);
        expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);

        // The chain still shows the close request: the next pass closes it.
        await mgr.checkTimeouts();
        await closeFinished(mgr, channelId);

        expect(close).toHaveBeenCalledTimes(2);
        const [, closedChannel, amount, metadata, closeSig] = close.mock.calls[1]!;
        expect([closedChannel, amount, metadata, closeSig]).toEqual([channelId, 1_000_000n, zeroV4, sig]);
        expect(mgr.hasSession(buyerIdentity.peerId)).toBe(false);
      });

      it('submits a stored top-up deferred during the outage on the next periodic pass, without a buyer message', async () => {
        const channelId = makeChannelId(46);
        const deadline = Math.floor(Date.now() / 1000) + 3600;
        // A top-up to 4.0M stored before the restart; 1.0M signed of a 2.0M deposit clears a 40% threshold.
        const topUp = vi.fn<Parameters<ChannelsClient['topUp']>, Promise<string>>(async () => '0xtopup');
        const { mgr, sig, zeroV4 } = await startSeller(channelId, { deposit: 2_000_000n }, {
          reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: deadline,
        }, (started) => {
          vi.spyOn(started.channelsClient, 'topUp').mockImplementation(topUp);
          vi.spyOn(started.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(4_000n);
        });
        await mgr.waitForTopUp(channelId, 1_000);
        expect(topUp).not.toHaveBeenCalled();

        probe.mockResolvedValue(noFacade);
        await mgr.checkTimeouts();
        await mgr.waitForTopUp(channelId, 1_000);

        expect(topUp).toHaveBeenCalledTimes(1);
        const [, toppedChannel, settleAmount, metadata, settleSig, newMax] = topUp.mock.calls[0]!;
        expect([toppedChannel, settleAmount, metadata, settleSig, newMax]).toEqual([channelId, 1_000_000n, zeroV4, sig, 4_000_000n]);
        expect(mgr.getReserveMax(channelId)).toBe(4_000_000n);
      });

      it('keeps a restarted one-off channel\'s stored top-up until its auth\'s metadata is restored, then submits it with those bytes', async () => {
        const channelId = makeChannelId(51);
        const deadline = Math.floor(Date.now() / 1000) + 3600;
        // As the contract does: it checks the buyer's signature over the metadata bytes sent with it.
        const topUp = vi.fn<Parameters<ChannelsClient['topUp']>, Promise<string>>(async (_signer, _channel, _amount, metadata) => {
          if (metadata !== encodeMetadataV4(0n, 0n, 0n)) throw new Error('execution reverted: InvalidSignature()');
          return '0xtopup';
        });
        // A one-off job whose create was accepted at a 1.0M opening reserve, with its top-up to 4.0M stored before the restart.
        const { mgr, sig, zeroV4 } = await startSeller(channelId, { deposit: 1_000_000n }, {
          channelKind: CHANNEL_KIND.ONE_OFF, requestCount: 1, tokensDelivered: '0', previousConsumption: '1000000',
          reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: deadline,
        }, (started) => {
          vi.spyOn(started.channelsClient, 'topUp').mockImplementation(topUp);
        });

        // The probe is down: which bytes the auth was signed over is unknown, so nothing is submitted and the top-up stays.
        expect(topUp).not.toHaveBeenCalled();
        expect(store.getChannel(channelId)).toMatchObject({
          status: CHANNEL_STATUS.ACTIVE, reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve',
        });
        await mgr.checkTimeouts();
        expect(topUp).not.toHaveBeenCalled();
        expect(store.getChannel(channelId)!.latestReserveAuthSig).toBe('0xreserve');

        // The RPC answers: the next periodic pass submits it with the bytes the buyer signed.
        probe.mockResolvedValue(noFacade);
        await mgr.checkTimeouts();
        await vi.waitFor(() => expect(mgr.getReserveMax(channelId)).toBe(4_000_000n));

        expect(topUp).toHaveBeenCalledTimes(1);
        const [, toppedChannel, settleAmount, metadata, settleSig, newMax, newDeadline, reserveSig] = topUp.mock.calls[0]!;
        expect([toppedChannel, settleAmount, metadata, settleSig, newMax, newDeadline, reserveSig])
          .toEqual([channelId, 1_000_000n, zeroV4, sig, 4_000_000n, BigInt(deadline), '0xreserve']);

        // Only once.
        await mgr.checkTimeouts();
        expect(topUp).toHaveBeenCalledTimes(1);
      });

      it('drops a stored top-up that expired during the outage instead of submitting it, and keeps the channel', async () => {
        const channelId = makeChannelId(47);
        const startedAt = Date.now();
        const deadline = Math.floor(startedAt / 1000) + 5;
        const topUp = vi.fn<Parameters<ChannelsClient['topUp']>, Promise<string>>(async () => {
          throw new Error('execution reverted: ChannelExpired()');
        });
        const { mgr } = await startSeller(channelId, { deposit: 2_000_000n }, {
          reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: deadline,
        }, (started) => {
          vi.spyOn(started.channelsClient, 'topUp').mockImplementation(topUp);
          vi.spyOn(started.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(4_000n);
        });
        await mgr.waitForTopUp(channelId, 1_000);

        // The RPC answers again only after the ReserveAuth's deadline.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt + 10_000);
        try {
          probe.mockResolvedValue(noFacade);
          await mgr.checkTimeouts();
          await mgr.waitForTopUp(channelId, 1_000);
        } finally {
          clock.mockRestore();
        }

        expect(topUp).not.toHaveBeenCalled();
        expect(store.getChannel(channelId)).toMatchObject({
          status: CHANNEL_STATUS.ACTIVE, reserveMaxAmount: null, latestReserveAuthSig: null, latestReserveDeadline: null,
        });
        expect(mgr.isChannelBlocked(channelId)).toBe(false);
        expect(mgr.getReserveMax(channelId)).toBe(2_000_000n);
      });

      it('closes at the on-chain settled amount when the chain settled past the stored auth', async () => {
        probe.mockResolvedValue(noFacade);
        const channelId = makeChannelId(48);
        // Another process settled 1.5M; the stored auth is for 1.0M, which no close can submit.
        const { mgr, close } = await startSeller(channelId, { settled: 1_500_000n });
        vi.mocked(mgr.channelsClient.getSession).mockResolvedValue(
          makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 1_500_000n, ...closeRequested() }),
        );

        await mgr.checkTimeouts();
        await closeFinished(mgr, channelId);

        expect(close).toHaveBeenCalledTimes(1);
        const [, closedChannel, amount, metadata, closeSig] = close.mock.calls[0]!;
        expect([closedChannel, amount, metadata, closeSig]).toEqual([channelId, 1_500_000n, '0x', '0x']);
        expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
      });

      it.each([
        ['signed auth', {}, 500_000n, 1_200_000n],
        ['ReserveAuth only, its first answer still streaming', {
          authMax: '0', tokensDelivered: '0', latestSpendingAuthSig: null,
        }, 0n, 700_000n],
      ] as const)('lets a request being served bill and the buyer sign for it before closing a channel the periodic check finds asked to close (%s)', async (_label, stored, spentBefore, finalAmount) => {
        probe.mockResolvedValue(noFacade);
        const channelId = makeChannelId(49);
        const { mgr, close } = await startSeller(channelId, {}, stored);
        // A billable stream is running when the periodic check is the first to see the close request.
        mgr.beginBillableRequest(buyerIdentity.peerId);
        vi.mocked(mgr.channelsClient.getSession).mockResolvedValue(
          makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 0n, ...closeRequested() }),
        );

        const inFlightChecks = vi.spyOn(mgr, 'hasInFlightRequests');
        await mgr.checkTimeouts();
        // The close has started and polled the running request again: it waits for it.
        const checksAtStart = inFlightChecks.mock.calls.length;
        expect(mgr['_idleCloses'].has(channelId)).toBe(true);
        await vi.waitFor(() => expect(inFlightChecks.mock.calls.length).toBeGreaterThan(checksAtStart));
        expect(close).not.toHaveBeenCalled();
        // No new work is admitted on it meanwhile.
        expect(mgr.isChannelBlocked(channelId)).toBe(true);

        // The stream ends: its spend is recorded and the buyer signs for it.
        mgr.recordSpend(channelId, finalAmount - spentBefore);
        const meta: SpendingAuthMetadata = { cumulativeInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 0n };
        const metadataHash = computeMetadataHash(meta);
        const finalSig = await signSpendingAuth(buyerIdentity.wallet, makeChannelsDomain(CHAIN_ID, CUSTOM_ADDR), {
          channelId, cumulativeAmount: finalAmount, metadataHash,
        });
        await expect(mgr.handleSpendingAuth(buyerIdentity.peerId, {
          channelId, cumulativeAmount: finalAmount.toString(), metadataHash, metadata: encodeMetadata(meta), spendingAuthSig: finalSig,
        }, mux)).resolves.toBe('accepted');
        mgr.endBillableRequest(buyerIdentity.peerId);

        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        const [, closedChannel, amount, metadata, closeSig] = close.mock.calls[0]!;
        expect([closedChannel, amount, metadata, closeSig]).toEqual([channelId, finalAmount, encodeMetadata(meta), finalSig]);
        expect(store.getChannel(channelId)!.tokensDelivered).toBe(finalAmount.toString());
      });

      it('submits a deferred top-up on the next periodic pass after a same-amount auth resend restored its metadata', async () => {
        const channelId = makeChannelId(50);
        const deadline = Math.floor(Date.now() / 1000) + 3600;
        const topUp = vi.fn<Parameters<ChannelsClient['topUp']>, Promise<string>>(async () => '0xtopup');
        const { mgr, sig, zeroV4 } = await startSeller(channelId, { deposit: 2_000_000n }, {
          reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: deadline,
        }, (started) => {
          vi.spyOn(started.channelsClient, 'topUp').mockImplementation(topUp);
          vi.spyOn(started.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(4_000n);
        });
        await mgr.waitForTopUp(channelId, 1_000);
        expect(topUp).not.toHaveBeenCalled();

        // The RPC answers, and the buyer sends its stored auth again, with its bytes: the metadata is back.
        probe.mockResolvedValue(noFacade);
        await expect(mgr.handleSpendingAuth(buyerIdentity.peerId, {
          channelId, cumulativeAmount: '1000000', metadataHash: keccak256(zeroV4), metadata: zeroV4, spendingAuthSig: sig,
        }, mux)).resolves.toBe('accepted');
        expect(store.getChannel(channelId)!.latestMetadata).toBe(zeroV4);
        expect(topUp).not.toHaveBeenCalled();

        await mgr.checkTimeouts();
        await mgr.waitForTopUp(channelId, 1_000);

        expect(topUp).toHaveBeenCalledTimes(1);
        const [, toppedChannel, settleAmount, metadata, settleSig, newMax] = topUp.mock.calls[0]!;
        expect([toppedChannel, settleAmount, metadata, settleSig, newMax]).toEqual([channelId, 1_000_000n, zeroV4, sig, 4_000_000n]);
      });
    });

    it('evicts channel that no longer exists on-chain', async () => {
      const channelId = makeChannelId(30);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, { reservedAt: Date.now() - RESERVE_VISIBILITY_GRACE_MS - 1 });

      const mgr = makeFreshManager();
      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);

      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(ZERO_CHANNEL);

      await mgr.validateHydratedChannels();

      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    });

    describe('behind a seller facade', () => {
      // The seller is configured with its facade contract; the facade's
      // channelsAddress() names the AntseedChannels that sets the domain.
      const FACADE_ADDR = '0x' + 'fa'.repeat(20);
      const UNDERLYING_ADDR = '0x' + 'ee'.repeat(20);
      const probeAnswer = '0x' + '00'.repeat(12) + UNDERLYING_ADDR.slice(2);
      let probe: ReturnType<typeof mockTimedOutProbe>;
      beforeEach(() => { probe = mockTimedOutProbe(); });
      afterEach(() => { probe.mockRestore(); });

      /** A hydrated facade channel, and the manager after its startup validation. */
      async function startFacadeSeller(channelId: string, opts: Partial<StoredChannel> = {}) {
        seedChannel(store, channelId, buyerIdentity, sellerIdentity, { sellerEvmAddr: FACADE_ADDR, ...opts });
        const mgr = makeFreshManager({ channelsContractAddress: FACADE_ADDR });
        vi.spyOn(mgr.channelsClient, 'getSession')
          .mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { seller: FACADE_ADDR }));
        await mgr.validateHydratedChannels();
        return mgr;
      }

      async function spendingAuthIn(channelsAddress: string, channelId: string): Promise<SpendingAuthPayload> {
        const meta: SpendingAuthMetadata = { cumulativeInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 0n };
        const metadataHash = computeMetadataHash(meta);
        const spendingAuthSig = await signSpendingAuth(buyerIdentity.wallet, makeChannelsDomain(CHAIN_ID, channelsAddress), {
          channelId, cumulativeAmount: 1_500_000n, metadataHash,
        });
        return { channelId, cumulativeAmount: '1500000', metadataHash, metadata: encodeMetadata(meta), spendingAuthSig };
      }

      it('keeps a delegated channel payable when startup address resolution times out', async () => {
        // Unresolved, the channel's on-chain seller may be the facade or this
        // node's wallet: the channel stays rather than end as stale.
        const channelId = makeChannelId(28);
        const metadata = encodeMetadata(ZERO_METADATA);
        const mgr = await startFacadeSeller(channelId, { latestMetadata: metadata });

        expect(probe).toHaveBeenCalledWith(expect.objectContaining({ to: FACADE_ADDR }));
        expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
        expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);

        // The seller still closes the channel with what the buyer signed, stored with its bytes.
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
        await mgr.settleSession(buyerIdentity.peerId);
        expect(close).toHaveBeenCalledWith(expect.anything(), channelId, 1_000_000n, metadata, storedSig('de'));
      });

      it('accepts a SpendingAuth in the facade domain once the RPC answers after a failed startup probe', async () => {
        probe.mockRejectedValueOnce(probeTimeout()).mockResolvedValue(probeAnswer);
        const channelId = makeChannelId(26);
        const mgr = await startFacadeSeller(channelId);
        const payload = await spendingAuthIn(UNDERLYING_ADDR, channelId);

        await expect(mgr.handleSpendingAuth(buyerIdentity.peerId, payload, mux)).resolves.toBe('accepted');
        const stored = store.getChannel(channelId)!;
        expect([stored.authMax, stored.latestSpendingAuthSig]).toEqual(['1500000', payload.spendingAuthSig]);
      });

      it('defers a SpendingAuth while the facade probe still fails, without checking it in a guessed domain', async () => {
        const channelId = makeChannelId(27);
        const mgr = await startFacadeSeller(channelId);
        const probesAtStart = probe.mock.calls.length;
        // Signed in the domain a seller that guessed "no facade" would check.
        const payload = await spendingAuthIn(FACADE_ADDR, channelId);

        await expect(mgr.handleSpendingAuth(buyerIdentity.peerId, payload, mux)).resolves.toBe('rejected');
        // Probed again for the auth rather than kept the startup guess.
        expect(probe.mock.calls.length).toBeGreaterThan(probesAtStart);
        const stored = store.getChannel(channelId)!;
        expect([stored.status, stored.authMax, stored.latestSpendingAuthSig]).toEqual([CHANNEL_STATUS.ACTIVE, '1000000', storedSig('de')]);
        expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
      });

      it('answers a close request with a retryable close_failed while the probe fails, not invalid_auth', async () => {
        const channelId = makeChannelId(24);
        const mgr = await startFacadeSeller(channelId, { latestMetadata: encodeMetadata(ZERO_METADATA) });
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
        // A valid auth: the seller cannot check it yet, so the buyer must keep it.
        const auth = await spendingAuthIn(UNDERLYING_ADDR, channelId);

        const result = await mgr.handleCloseChannelRequest(buyerIdentity.peerId, { version: 1, ...auth }, mux);

        expect(result).toMatchObject({ status: 'rejected', code: 'close_failed', retryAfterMs: expect.any(Number) });
        expect(close).not.toHaveBeenCalled();
      });

      it('accepts a SpendingAuth for a seller on the deployed channels contract while the probe fails', async () => {
        // The deployed AntseedChannels is no facade: its domain needs no probe.
        const channelId = makeChannelId(25);
        seedChannel(store, channelId, buyerIdentity, sellerIdentity);
        const mgr = makeFreshManager();
        vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity));
        await mgr.validateHydratedChannels();
        const payload = await spendingAuthIn(CONTRACT_ADDR, channelId);

        await expect(mgr.handleSpendingAuth(buyerIdentity.peerId, payload, mux)).resolves.toBe('accepted');
        expect(store.getChannel(channelId)!.authMax).toBe('1500000');
      });
    });

    it('keeps a just-reserved channel the chain read does not show yet', async () => {
      const channelId = makeChannelId(29);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(ZERO_CHANNEL);

      await mgr.validateHydratedChannels();

      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    });

    it('evicts channel with settled on-chain status', async () => {
      const channelId = makeChannelId(31);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 }),
      );

      await mgr.validateHydratedChannels();

      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    });

    it('keeps the pool a channel ended with for its notice, for a seller restarted without that pool', async () => {
      const channelId = makeChannelId(35);
      const pool = '0x' + '77'.repeat(20);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);
      const failing = vi.fn(async () => { throw new Error('rpc down'); });
      const endedChannelPool = vi.fn(() => pool);
      const mgr = makeFreshManager({ onChannelEnded: failing, endedChannelPool });
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 }),
      );
      await mgr.validateHydratedChannels();
      await vi.waitFor(() => expect(failing).toHaveBeenCalledWith(channelId, CONTRACT_ADDR, null, pool));
      expect(endedChannelPool).toHaveBeenCalledWith(expect.objectContaining({ sessionId: channelId }));
      await vi.waitFor(() => expect(store.getDueEndedChannelNotices(Number.MAX_SAFE_INTEGER, 10)).toEqual([
        expect.objectContaining({ sessionId: channelId, poolAddress: pool, failures: 1 }),
      ]));

      // Restarted with no colony pool configured: the notice still names the pool it ended with.
      const succeeding = vi.fn(async () => {});
      const restarted = makeFreshManager({ onChannelEnded: succeeding, endedChannelPool: () => null });
      store.deferEndedChannelNotice(channelId, 1, 0);
      await restarted.checkTimeouts();
      await vi.waitFor(() => expect(succeeding).toHaveBeenCalledWith(channelId, CONTRACT_ADDR, null, pool));
      await vi.waitFor(() => expect(store.countEndedChannelNotices()).toBe(0));
    });

    it('reports a channel found ended on-chain, and survives the listener failing', async () => {
      const channelId = makeChannelId(33);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);
      const onChannelEnded = vi.fn(async () => { throw new Error('listener failed'); });

      const mgr = makeFreshManager({ onChannelEnded });
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 }),
      );

      await mgr.validateHydratedChannels();

      await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledWith(channelId, CONTRACT_ADDR, null, null));
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    });

    it('makes a failed channel-ended call again once it is due, also after a restart, until it succeeds', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const channelId = makeChannelId(34);
        seedChannel(store, channelId, buyerIdentity, sellerIdentity);
        const failing = vi.fn(async () => { throw new Error('rpc down'); });
        const mgr = makeFreshManager({ onChannelEnded: failing });
        vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
          makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 }),
        );

        await mgr.validateHydratedChannels();
        await vi.waitFor(() => expect(failing).toHaveBeenCalledOnce());
        const waiting = (): number => store.getDueEndedChannelNotices(Date.now(), 10).length;
        await vi.waitFor(() => expect(waiting()).toBe(0));
        expect(store.countEndedChannelNotices()).toBe(1);

        // Not due yet: nothing is called.
        await mgr.checkTimeouts();
        expect(failing).toHaveBeenCalledOnce();

        vi.setSystemTime(Date.now() + CHANNEL_ENDED_RETRY_MIN_MS);
        await mgr.checkTimeouts();
        await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(waiting()).toBe(0));
        expect(store.countEndedChannelNotices()).toBe(1);

        // A restarted seller reads the stored notice and keeps its wait, twice as long now.
        const succeeding = vi.fn(async () => {});
        const restarted = makeFreshManager({ onChannelEnded: succeeding });
        vi.setSystemTime(Date.now() + CHANNEL_ENDED_RETRY_MIN_MS);
        await restarted.checkTimeouts();
        expect(succeeding).not.toHaveBeenCalled();
        vi.setSystemTime(Date.now() + CHANNEL_ENDED_RETRY_MIN_MS);
        await restarted.checkTimeouts();
        await vi.waitFor(() => expect(succeeding).toHaveBeenCalledWith(channelId, CONTRACT_ADDR, null, null));
        await vi.waitFor(() => expect(store.countEndedChannelNotices()).toBe(0));

        vi.setSystemTime(Date.now() + CHANNEL_ENDED_RETRY_MAX_MS);
        await restarted.checkTimeouts();
        expect(succeeding).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('reaches the notices behind more failing ones than one pass starts', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // More failing notices than the old 100-row read, then two that can succeed.
        const failingCount = 6 * CHANNEL_ENDED_RETRY_BATCH;
        const failingIds = new Set<string>();
        for (let i = 0; i < failingCount; i++) {
          const id = makeChannelId(1000 + i);
          failingIds.add(id);
          store.addEndedChannelNotice(id, CONTRACT_ADDR);
          vi.setSystemTime(Date.now() + 1);
        }
        const laterIds = [makeChannelId(5000), makeChannelId(5001)];
        for (const id of laterIds) store.addEndedChannelNotice(id, CONTRACT_ADDR);

        const delivered: string[] = [];
        let running = 0;
        let mostRunning = 0;
        const onChannelEnded = vi.fn(async (channelId: string) => {
          running += 1;
          mostRunning = Math.max(mostRunning, running);
          await Promise.resolve();
          running -= 1;
          if (failingIds.has(channelId)) throw new Error('rpc down');
          delivered.push(channelId);
        });
        const mgr = makeFreshManager({ onChannelEnded });

        // Each pass starts one batch; the failed ones wait, so the next pass reads past them.
        for (let pass = 0; pass < 7; pass++) {
          const callsBefore = onChannelEnded.mock.calls.length;
          await mgr.checkTimeouts();
          await vi.waitFor(() => expect(running).toBe(0));
          expect(onChannelEnded.mock.calls.length - callsBefore).toBeLessThanOrEqual(CHANNEL_ENDED_RETRY_BATCH);
        }

        expect(mostRunning).toBeLessThanOrEqual(CHANNEL_ENDED_RETRY_BATCH);
        expect(delivered.sort()).toEqual([...laterIds].sort());
        expect(onChannelEnded).toHaveBeenCalledTimes(failingCount + laterIds.length);
        await vi.waitFor(() => expect(store.countEndedChannelNotices()).toBe(failingCount));
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports the Channels contract a channel was reserved on, also once the seller runs on another', async () => {
      const channelId = makeChannelId(35);
      const replaced = '0x' + 'ab'.repeat(20);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, { channelsAddress: replaced });
      const onChannelEnded = vi.fn();

      // This seller now resolves CONTRACT_ADDR: the registry moved on after the reserve.
      const mgr = makeFreshManager({ onChannelEnded });
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 }),
      );

      await mgr.validateHydratedChannels();

      await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledWith(channelId, replaced, null, null));
      await vi.waitFor(() => expect(store.countEndedChannelNotices()).toBe(0));
    });

    it('never leaves a channel ended in the store without its notice: a failed write is found again after a restart', async () => {
      const channelId = makeChannelId(39);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);
      const onChannelEnded = vi.fn();
      const ended = makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 });

      const mgr = makeFreshManager({ onChannelEnded });
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(ended);
      // The process dies writing the notice: the status written with it is gone too.
      const failedWrite = vi.spyOn(store, 'addEndedChannelNotice').mockImplementationOnce(() => { throw new Error('killed'); });
      await mgr.validateHydratedChannels();
      expect(failedWrite).toHaveBeenCalledOnce();
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
      expect(store.countEndedChannelNotices()).toBe(0);
      expect(onChannelEnded).not.toHaveBeenCalled();

      const restarted = makeFreshManager({ onChannelEnded });
      vi.spyOn(restarted.channelsClient, 'getSession').mockResolvedValue(ended);
      await restarted.validateHydratedChannels();
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
      await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledWith(channelId, CONTRACT_ADDR, null, null));
      await vi.waitFor(() => expect(store.countEndedChannelNotices()).toBe(0));
    });

    it('waits at shutdown for a channel-ended call still running, which then clears its notice', async () => {
      const channelId = makeChannelId(36);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);
      let finish!: () => void;
      const onChannelEnded = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
      const mgr = makeFreshManager({ onChannelEnded });
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 }),
      );

      await mgr.validateHydratedChannels();
      await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledOnce());

      let stopped = false;
      const stopping = mgr.stopChannelEndedCalls(5_000).then((finished) => { stopped = true; return finished; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopped).toBe(false);
      finish();
      expect(await stopping).toBe(true);
      expect(store.countEndedChannelNotices()).toBe(0);
    });

    it.each(['succeeds', 'fails'])('leaves the store alone when a channel-ended call %s after shutdown stopped waiting for it', async (outcome) => {
      const channelId = makeChannelId(37);
      const laterId = makeChannelId(38);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);
      let finish!: () => void;
      let fail!: (err: Error) => void;
      const onChannelEnded = vi.fn(() => new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }));
      const mgr = makeFreshManager({ onChannelEnded });
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 2 }),
      );
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        await mgr.validateHydratedChannels();
        await vi.waitFor(() => expect(onChannelEnded).toHaveBeenCalledOnce());

        expect(await mgr.stopChannelEndedCalls(10)).toBe(false);
        // The node closes the channel store next: any write from here on throws.
        const closed = (): never => { throw new Error('The database connection is not open'); };
        const remove = vi.spyOn(store, 'removeEndedChannelNotice').mockImplementation(closed);
        const defer = vi.spyOn(store, 'deferEndedChannelNotice').mockImplementation(closed);

        if (outcome === 'succeeds') finish(); else fail(new Error('rpc down'));
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(remove).not.toHaveBeenCalled();
        expect(defer).not.toHaveBeenCalled();
        expect(unhandled).not.toHaveBeenCalled();
        // Still stored, for the next start.
        expect(store.countEndedChannelNotices()).toBe(1);

        // And no call starts once stopped.
        store.addEndedChannelNotice(laterId, null);
        await mgr.checkTimeouts();
        expect(onChannelEnded).toHaveBeenCalledOnce();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('keeps channel and reconciles when active on-chain with higher settled', async () => {
      const channelId = makeChannelId(32);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, { tokensDelivered: '100000' });

      const mgr = makeFreshManager();
      expect(mgr.getCumulativeSpend(channelId)).toBe(100_000n);

      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 800_000n }),
      );

      await mgr.validateHydratedChannels();

      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
      expect(mgr.getCumulativeSpend(channelId)).toBe(800_000n);
    });

    it('resubmits a stored top-up the chain has not applied after a restart', async () => {
      const channelId = makeChannelId(37);
      const deadline = Math.floor(Date.now() / 1000) + 3600;
      // Spend went past the 2.0M deposit while a top-up to 4.0M was mining; the seller stopped before it landed.
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '1900000', tokensDelivered: '2100000', previousConsumption: '2000000',
        reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: deadline,
      });

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 0n }));
      vi.spyOn(mgr.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(6_500n);
      const topUp = vi.spyOn(mgr.channelsClient, 'topUp').mockResolvedValue('0xtopup');
      await mgr.validateHydratedChannels();
      await mgr.waitForTopUp(channelId, 1_000);

      expect(topUp).toHaveBeenCalledTimes(1);
      const [, toppedChannel, settleAmount, , , newMax, newDeadline, reserveSig] = topUp.mock.calls[0]!;
      expect([toppedChannel, settleAmount, newMax, newDeadline, reserveSig]).toEqual([channelId, 1_900_000n, 4_000_000n, BigInt(deadline), '0xreserve']);
      expect(mgr.getReserveMax(channelId)).toBe(4_000_000n);
    });

    it('resubmits a stored top-up on the next periodic check when the startup read failed', async () => {
      const channelId = makeChannelId(36);
      const deadline = Math.floor(Date.now() / 1000) + 3600;
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '1900000', tokensDelivered: '2100000', previousConsumption: '2000000',
        reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: deadline,
      });

      const mgr = makeFreshManager();
      const getSession = vi.spyOn(mgr.channelsClient, 'getSession')
        .mockRejectedValueOnce(new Error('rpc unavailable'))
        .mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 0n }));
      vi.spyOn(mgr.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(6_500n);
      const topUp = vi.spyOn(mgr.channelsClient, 'topUp').mockResolvedValue('0xtopup');
      await mgr.validateHydratedChannels();
      expect(topUp).not.toHaveBeenCalled();

      // The RPC is back: the periodic check restores it, without a restart or the buyer sending it again.
      await mgr.checkTimeouts();
      await mgr.waitForTopUp(channelId, 1_000);
      expect(getSession).toHaveBeenCalledTimes(2);
      expect(topUp).toHaveBeenCalledTimes(1);
      expect(mgr.getReserveMax(channelId)).toBe(4_000_000n);

      // Only once: a later check does not submit it again.
      await mgr.checkTimeouts();
      expect(topUp).toHaveBeenCalledTimes(1);
    });

    it('does not resubmit a stored top-up the chain already applied', async () => {
      const channelId = makeChannelId(38);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '1900000', previousConsumption: '2000000',
        reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: Math.floor(Date.now() / 1000) + 3600,
      });

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 4_000_000n, settled: 0n }));
      const topUp = vi.spyOn(mgr.channelsClient, 'topUp').mockResolvedValue('0xtopup');
      await mgr.validateHydratedChannels();
      await mgr.waitForTopUp(channelId, 1_000);

      expect(topUp).not.toHaveBeenCalled();
      expect(mgr.getReserveMax(channelId)).toBe(4_000_000n);
      expect(store.getChannel(channelId)?.latestReserveAuthSig).toBeNull();
    });

    it('stores the on-chain deadline of a stored top-up the chain already applied', async () => {
      const channelId = makeChannelId(38);
      const openingDeadline = Math.floor(Date.now() / 1000) + 3600;
      const topUpDeadline = openingDeadline + 3600;
      // The top-up landed while the seller was stopped, before it recorded the receipt.
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        deadline: openingDeadline, authMax: '1900000', previousConsumption: '2000000',
        reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: topUpDeadline,
        updatedAt: Date.now() - 13 * 3_600_000,
      });

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 4_000_000n, settled: 0n, deadline: BigInt(topUpDeadline) }),
      );
      const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
      await mgr.validateHydratedChannels();

      expect(store.getChannel(channelId)).toMatchObject({ previousConsumption: '4000000', deadline: topUpDeadline, latestReserveAuthSig: null });
      // Not buyer activity: the idle close is due at once.
      await mgr.checkTimeouts();
      expect(close.mock.calls.map((call) => call[2])).toEqual([1_900_000n]);
    });

    it('repairs a stored deadline that differs from the chain\'s for the same deposit', async () => {
      const channelId = makeChannelId(42);
      const openingDeadline = Math.floor(Date.now() / 1000) + 3600;
      const topUpDeadline = openingDeadline + 3600;
      // A top-up stored by an older release: its ceiling, without its deadline.
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        deadline: openingDeadline, authMax: '1900000', previousConsumption: '4000000',
      });

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 4_000_000n, settled: 0n, deadline: BigInt(topUpDeadline) }),
      );
      await mgr.validateHydratedChannels();

      expect(store.getChannel(channelId)).toMatchObject({ previousConsumption: '4000000', deadline: topUpDeadline });
    });

    it('keeps the stored reserve when a chain read shows a smaller deposit', async () => {
      const channelId = makeChannelId(43);
      const openingDeadline = Math.floor(Date.now() / 1000) + 3600;
      const topUpDeadline = openingDeadline + 3600;
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        deadline: topUpDeadline, authMax: '1900000', previousConsumption: '4000000',
      });

      const mgr = makeFreshManager();
      // A lagging read, from before the top-up landed.
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 0n, deadline: BigInt(openingDeadline) }),
      );
      await mgr.validateHydratedChannels();

      expect(store.getChannel(channelId)).toMatchObject({ previousConsumption: '4000000', deadline: topUpDeadline });
    });

    it('drops a stored top-up whose deadline passed instead of resubmitting it', async () => {
      const channelId = makeChannelId(39);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '1900000', tokensDelivered: '2100000', previousConsumption: '2000000',
        reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: Math.floor(Date.now() / 1000) - 1,
        updatedAt: Date.now() - 13 * 3_600_000,
      });

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 0n }));
      const topUp = vi.spyOn(mgr.channelsClient, 'topUp').mockResolvedValue('0xtopup');
      await mgr.validateHydratedChannels();
      await mgr.waitForTopUp(channelId, 1_000);

      expect(topUp).not.toHaveBeenCalled();
      expect(mgr.hasPendingTopUp(channelId)).toBe(false);
      expect(mgr.getReserveMax(channelId)).toBe(2_000_000n);
      expect(store.getChannel(channelId)?.latestReserveAuthSig).toBeNull();
      // Not buyer activity: the idle close is due at once.
      const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
      await mgr.checkTimeouts();
      expect(close.mock.calls.map((call) => call[2])).toEqual([1_900_000n]);
    });

    describe('a channel restored with a top-up that expired', () => {
      const deposit = 2_000_000n;

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      /** The channel as stored, with work past its deposit unless `opts` says otherwise, and a seller started over it. */
      function restartOver(channelId: string, opts: Partial<StoredChannel> = {}) {
        seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
          authMax: '1000000', tokensDelivered: '2100000', previousConsumption: deposit.toString(),
          reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: Math.floor(Date.now() / 1000) - 1,
          ...opts,
        });
        const mgr = makeFreshManager();
        const getSession = vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit, settled: 0n }));
        return { mgr, getSession };
      }

      it('asks the buyer for 60 seconds, then closes', async () => {
        const channelId = makeChannelId(170);
        const { mgr } = restartOver(channelId);
        const close = vi.spyOn(mgr, 'closeSessionWhenIdle').mockResolvedValue();
        await mgr.validateHydratedChannels();

        expect(mgr.askAfterRestart(channelId)).toBe(true);
        vi.setSystemTime(Date.now() + 59_999);
        expect(mgr.askAfterRestart(channelId)).toBe(true);
        await mgr.checkTimeouts();
        expect(close).not.toHaveBeenCalled();

        vi.setSystemTime(Date.now() + 1);
        expect(mgr.askAfterRestart(channelId)).toBe(false);
        await mgr.checkTimeouts();
        expect(close).toHaveBeenCalledOnce();
      });

      it('does not ask for work that passes the deposit only after the restart', async () => {
        const channelId = makeChannelId(171);
        const { mgr } = restartOver(channelId, { tokensDelivered: '1900000' });
        await mgr.validateHydratedChannels();

        mgr.recordSpend(channelId, 200_000n);

        expect(mgr.askAfterRestart(channelId)).toBe(false);
      });

      it('does not ask once a chain read shows the buyer asked to close', async () => {
        const closing = makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit, settled: 0n, closeRequestedAt: 1n });
        // The startup read fails, and the check that restores the channel later sees the pending close.
        const deferredId = makeChannelId(172);
        const deferred = restartOver(deferredId);
        deferred.getSession.mockRejectedValueOnce(new Error('rpc timeout')).mockResolvedValue(closing);
        await deferred.mgr.validateHydratedChannels();
        await deferred.mgr.checkTimeouts();
        expect(deferred.mgr.askAfterRestart(deferredId)).toBe(false);

        // The buyer is already being asked when a request's read of the deposit sees it.
        const askedId = makeChannelId(173);
        store.updateChannelStatus(deferredId, CHANNEL_STATUS.SETTLED);
        const asked = restartOver(askedId);
        await asked.mgr.validateHydratedChannels();
        expect(asked.mgr.askAfterRestart(askedId)).toBe(true);
        asked.getSession.mockResolvedValue(closing);
        await asked.mgr.refreshReserveMaxFromChain(askedId);
        expect(asked.mgr.askAfterRestart(askedId)).toBe(false);
      });

      it('closes when the check that restores the channel shows a landed top-up and a close request', async () => {
        const channelId = makeChannelId(180);
        const { mgr, getSession } = restartOver(channelId, { authMax: deposit.toString() });
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose');
        getSession.mockRejectedValueOnce(new Error('rpc timeout'))
          .mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 4_000_000n, settled: 0n, closeRequestedAt: 1n }));
        await mgr.validateHydratedChannels();
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });

        await mgr.checkTimeouts();
        await vi.advanceTimersByTimeAsync(6_000);

        expect(close.mock.calls.map((call) => call[2])).toEqual([deposit]);
      });

      it.each(['at startup', 'while the buyer is asked'])('closes again after a failed close when the buyer asked to close on chain %s', async (when) => {
        const channelId = makeChannelId(175);
        const { mgr, getSession } = restartOver(channelId, { authMax: deposit.toString() });
        const close = vi.spyOn(mgr.channelsClient, 'close').mockRejectedValueOnce(new Error('rpc down')).mockResolvedValue('0xclose');
        const closing = makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit, settled: 0n, closeRequestedAt: 1n });
        if (when === 'at startup') getSession.mockResolvedValue(closing);
        await mgr.validateHydratedChannels();
        if (when !== 'at startup') {
          expect(mgr.askAfterRestart(channelId)).toBe(true);
          getSession.mockResolvedValue(closing);
          await mgr.checkTimeouts();
          await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        }
        expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.ACTIVE);

        await mgr.checkTimeouts();

        await vi.waitFor(() => expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.SETTLED));
        expect(close.mock.calls.map((call) => call[2])).toEqual([deposit, deposit]);
      });

      it.each([
        ['waits for a buyer that is being asked', true],
        ['still closes a channel whose buyer was not asked', false],
      ])('the idle close %s', async (_, asked) => {
        const channelId = makeChannelId(176);
        const { mgr } = restartOver(channelId);
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose');
        vi.spyOn(mgr.channelsClient, 'settle').mockResolvedValue('0xsettle');
        await mgr.validateHydratedChannels();
        store.upsertChannel({ ...store.getChannel(channelId)!, updatedAt: Date.now() - DEFAULT_CLOSE_IDLE_MS + 30_000 });
        if (asked) expect(mgr.askAfterRestart(channelId)).toBe(true);

        vi.setSystemTime(Date.now() + 40_000);
        await mgr.checkTimeouts();

        expect(close).toHaveBeenCalledTimes(asked ? 0 : 1);
      });

      it("the session tracker's idle close waits for a buyer that is being asked", async () => {
        const channelId = makeChannelId(177);
        const { mgr } = restartOver(channelId);
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose');
        await mgr.validateHydratedChannels();
        const idleClose = () => mgr.settleSession(buyerIdentity.peerId, { cleanupOnFailure: true, onlyIfIdle: true });

        expect(mgr.askAfterRestart(channelId)).toBe(true);
        await idleClose();
        expect(close).not.toHaveBeenCalled();

        vi.setSystemTime(Date.now() + 60_000);
        await idleClose();
        expect(close).toHaveBeenCalledOnce();
      });

      it.each([
        ['goes on when the top-up lands', true],
        ['closes at the deposit when the top-up fails for good', false],
      ])('a channel whose top-up the buyer makes possible during the close after the ask %s', async (_, lands) => {
        const channelId = makeChannelId(178);
        // Too little is accepted for the stored top-up, which is still valid.
        const { mgr } = restartOver(channelId, { latestReserveDeadline: Math.floor(Date.now() / 1000) + 3_600 });
        vi.spyOn(mgr.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(6_500n);
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose');
        let finishTopUp!: () => void;
        const topUp = vi.spyOn(mgr.channelsClient, 'topUp').mockImplementation(() => new Promise((resolve, reject) => {
          finishTopUp = () => (lands ? resolve('0xtopup') : reject(new Error('execution reverted: ChannelNotActive')));
        }));
        await mgr.validateHydratedChannels();
        await mgr.waitForTopUp(channelId);
        expect(topUp).not.toHaveBeenCalled();
        expect(mgr.askAfterRestart(channelId)).toBe(true);
        vi.setSystemTime(Date.now() + 60_000);

        const closeAfterAsk = vi.spyOn(mgr, 'closeSessionWhenIdle');
        await mgr.checkTimeouts();
        const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: deposit });
        const result = await mgr.handleCloseChannelRequest(buyerIdentity.peerId, { version: 1, ...auth }, mux);
        expect(result).toMatchObject({ status: 'rejected', code: 'pending_auth' });
        await closeAfterAsk.mock.results[0]!.value;
        await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());
        expect(close).not.toHaveBeenCalled();

        finishTopUp();
        await mgr.waitForTopUp(channelId);
        expect(close.mock.calls.map((call) => call[2])).toEqual(lands ? [] : [deposit]);
        expect(mgr.getReserveMax(channelId)).toBe(lands ? 4_000_000n : 0n);
      });

      it.each([
        ['goes on when the top-up lands', 'lands', []],
        ['closes when the top-up fails for good', 'fails', [1_400_000n]],
        ['closes when the buyer asked to close on chain', 'closing', [1_000_000n]],
        ['closes when the buyer asks to close on chain after it landed and the first close fails', 'closing later', [1_400_000n, 1_400_000n]],
        ['closes when the channel is used up again after it landed', 'exhausted later', [1_400_000n]],
        ['closes when the channel is blocked just as that close stops', 'blocked later', [1_400_000n]],
      ])('a channel whose top-up is over before the close after the ask stops waiting %s', async (_, outcome, closedAt) => {
        const channelId = makeChannelId(179);
        const { mgr, getSession } = restartOver(channelId, { latestReserveDeadline: Math.floor(Date.now() / 1000) + 3_600 });
        vi.spyOn(mgr.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(6_500n);
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose');
        const topUp = vi.spyOn(mgr.channelsClient, 'topUp').mockImplementation(async () => {
          if (outcome === 'fails') throw new Error('execution reverted: ChannelNotActive');
          return '0xtopup';
        });
        await mgr.validateHydratedChannels();
        await mgr.waitForTopUp(channelId);
        expect(mgr.askAfterRestart(channelId)).toBe(true);
        // The startup check needs real timers; from here the close's wait is stepped through.
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(Date.now() + 60_000);
        const sign = async (cumulativeAmount: bigint) => {
          const { reserveSalt: _salt, reserveMaxAmount: _max, reserveDeadline: _deadline, ...auth } =
            await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount });
          expect(await mgr.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
        };
        const closeAfterAsk = vi.spyOn(mgr, 'closeSessionWhenIdle');
        await mgr.checkTimeouts();

        if (outcome === 'closing') {
          // One read shows a top-up that landed before the restart and the close request.
          getSession.mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 4_000_000n, settled: 0n, closeRequestedAt: 1n }));
          await mgr.refreshReserveMaxFromChain(channelId);
          expect(mgr.getReserveMax(channelId)).toBe(4_000_000n);
        } else {
          // Enough for the top-up, but not what the close waits for.
          await sign(1_400_000n);
          await vi.advanceTimersByTimeAsync(0);
          expect(topUp).toHaveBeenCalledOnce();
          expect(close).not.toHaveBeenCalled();
        }
        if (outcome === 'closing later') {
          close.mockRejectedValueOnce(new Error('rpc down'));
          await mgr.handleCloseRequested(channelId);
        }
        // What a request answered `channel_exhausted` does: it joins the waiting close.
        if (outcome === 'exhausted later') void mgr.closeSessionWhenIdle(buyerIdentity.peerId);
        if (outcome === 'blocked later') {
          vi.spyOn(mgr, 'isTopUpRunning').mockImplementationOnce(() => {
            queueMicrotask(() => mgr.blockChannelForBuyer(buyerIdentity.peerId, 'test'));
            return false;
          });
        }
        await vi.advanceTimersByTimeAsync(12_000);
        await closeAfterAsk.mock.results[0]!.value;

        expect(close.mock.calls.map((call) => call[2])).toEqual(closedAt);
        if (outcome !== 'lands') return;
        // What the buyer signs next is collected in full.
        expect(mgr.getReserveMax(channelId)).toBe(4_000_000n);
        await sign(2_100_000n);
        await mgr.settleSession(buyerIdentity.peerId);
        expect(close.mock.calls.map((call) => call[2])).toEqual([2_100_000n]);
      });

      it('still releases a reserve nothing was signed for once its deadline passes', async () => {
        const channelId = makeChannelId(174);
        const { mgr } = restartOver(channelId, { authMax: '0', latestBuyerSig: null, latestSpendingAuthSig: null });
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose');
        await mgr.validateHydratedChannels();
        expect(mgr.askAfterRestart(channelId)).toBe(true);

        // Past the ask and past the channel's deadline.
        vi.setSystemTime(Date.now() + 3_601_000);
        await mgr.checkTimeouts();

        expect(close.mock.calls.map((call) => call.slice(1))).toEqual([[channelId, 0n, '0x', '0x']]);
      });
    });

    it('blocks and closes the channel when a resubmitted top-up is rejected', async () => {
      const channelId = makeChannelId(40);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '1900000', tokensDelivered: '2100000', previousConsumption: '2000000',
        reserveMaxAmount: '4000000', latestReserveAuthSig: '0xreserve', latestReserveDeadline: Math.floor(Date.now() / 1000) + 3600,
      });

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { deposit: 2_000_000n, settled: 0n }));
      vi.spyOn(mgr.channelsClient, 'getTopUpSettledThresholdBps').mockResolvedValue(6_500n);
      const topUp = vi.spyOn(mgr.channelsClient, 'topUp').mockRejectedValue(new Error('execution reverted: ChannelExpired()'));
      const close = vi.spyOn(mgr, 'closeSessionWhenIdle').mockResolvedValue();
      await mgr.validateHydratedChannels();
      // The deposit read is short of the top-up: it is read again after the recheck wait before the close.
      await mgr.waitForTopUp(channelId, LANDED_TOP_UP_RECHECK_MS + 1_000);

      expect(topUp).toHaveBeenCalledTimes(1);
      expect(mgr.isChannelBlocked(channelId)).toBe(true);
      expect(mgr.hasPendingTopUp(channelId)).toBe(false);
      expect(close).toHaveBeenCalledWith(buyerIdentity.peerId);
      expect(mgr.getReserveMax(channelId)).toBe(2_000_000n);
    });

    it('clears stale auth when authMax < on-chain settled', async () => {
      const channelId = makeChannelId(36);
      // authMax=600000 < on-chain settled=800000 → auth is stale
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '600000',
        tokensDelivered: '100000',
        latestSpendingAuthSig: storedSig('01'),
      });

      const mgr = makeFreshManager();

      // Verify auth was hydrated
      const settleParams = (mgr as unknown as { _getSettleParams: (id: string) => { amount: bigint } })._getSettleParams(channelId);
      expect(settleParams.amount).toBeGreaterThan(0n);

      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 800_000n }),
      );

      await mgr.validateHydratedChannels();

      // Auth should be cleared — nothing can submit 600000 once 800000 settled
      const settleParamsAfter = (mgr as unknown as { _getSettleParams: (id: string) => { amount: bigint } })._getSettleParams(channelId);
      expect(settleParamsAfter.amount).toBe(0n);
    });

    it('keeps an auth at exactly the on-chain settled amount, which a close still submits', async () => {
      const channelId = makeChannelId(39);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '800000',
        tokensDelivered: '100000',
        latestSpendingAuthSig: storedSig('ce'),
      });
      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 800_000n }),
      );

      await mgr.validateHydratedChannels();

      // A colony pool pays the worker attribution it carries (signed at the reserve ceiling) on close.
      const settleParams = (mgr as unknown as { _getSettleParams: (id: string) => { amount: bigint; sig: string } })._getSettleParams(channelId);
      expect(settleParams).toMatchObject({ amount: 800_000n, sig: storedSig('ce') });
    });

    it('preserves valid auth when authMax > on-chain settled', async () => {
      const channelId = makeChannelId(37);
      // authMax=1000000 > on-chain settled=800000 → auth is still valid
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '1000000',
        tokensDelivered: '100000',
        latestSpendingAuthSig: storedSig('0a'),
      });

      const mgr = makeFreshManager();

      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 800_000n }),
      );

      await mgr.validateHydratedChannels();

      // Auth should remain — settle(1000000) would succeed since 1000000 > 800000
      const settleParams = (mgr as unknown as { _getSettleParams: (id: string) => { amount: bigint } })._getSettleParams(channelId);
      expect(settleParams.amount).toBeGreaterThan(0n);
    });

    it('does NOT clear auth when no reconciliation needed', async () => {
      const channelId = makeChannelId(38);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        tokensDelivered: '800000',
        latestSpendingAuthSig: storedSig('0a'),
      });

      const mgr = makeFreshManager();

      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 500_000n }),
      );

      await mgr.validateHydratedChannels();

      // No reconciliation (local 800k > on-chain 500k), auth should remain
      const settleParams = (mgr as unknown as { _getSettleParams: (id: string) => { amount: bigint } })._getSettleParams(channelId);
      expect(settleParams.amount).toBeGreaterThan(0n);
    });

    it('keeps channel hydrated on RPC failure', async () => {
      const channelId = makeChannelId(33);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockRejectedValue(new Error('RPC timeout'));

      await mgr.validateHydratedChannels();

      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    });

    it('evicts channel with mismatched parties', async () => {
      const channelId = makeChannelId(34);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);

      const mgr = makeFreshManager();
      const otherBuyer = createTestIdentity();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(otherBuyer, sellerIdentity),
      );

      await mgr.validateHydratedChannels();

      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    });

    it('keeps channel with unknown on-chain status', async () => {
      const channelId = makeChannelId(35);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { status: 99 }),
      );

      await mgr.validateHydratedChannels();

      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
    });

    it('closes channel with stored voucher when close was requested while offline', async () => {
      const channelId = makeChannelId(121);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { closeRequestedAt: 12345n }),
      );
      const closeSpy = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');

      await mgr.validateHydratedChannels();

      expect(closeSpy).toHaveBeenCalledOnce();
      const closeArgs = closeSpy.mock.calls[0]!;
      expect(closeArgs[1]).toBe(channelId);
      expect(closeArgs[2]).toBe(1_000_000n);
      expect(closeArgs[4]).toBe(storedSig('de'));
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.SETTLED);
      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(false);
    });

    it('cleans up close-pending channel without a voucher instead of closing', async () => {
      const channelId = makeChannelId(122);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
        authMax: '0',
        latestSpendingAuthSig: null,
      });

      const mgr = makeFreshManager();
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { closeRequestedAt: 12345n }),
      );
      const closeSpy = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');

      await mgr.validateHydratedChannels();

      expect(closeSpy).not.toHaveBeenCalled();
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.TIMEOUT);
      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(false);
    });

    it('keeps close-pending channel when serveWhileClosePending is set', async () => {
      const channelId = makeChannelId(123);
      seedChannel(store, channelId, buyerIdentity, sellerIdentity);

      const mgr = makeFreshManager({ serveWhileClosePending: true });
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { closeRequestedAt: 12345n }),
      );
      const closeSpy = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');

      await mgr.validateHydratedChannels();

      expect(closeSpy).not.toHaveBeenCalled();
      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
      expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    });

    // #1509: the idle settle and close timers belong to buyers that sent a
    // request to this process, so a channel reloaded from the store whose buyer
    // never comes back had neither.
    describe('idle channels reloaded after a restart', () => {
      const MINUTE = 60_000;
      const HOUR = 60 * MINUTE;
      const SIGNED = 1_000_000n;
      const metadata = encodeMetadata(ZERO_METADATA);

      beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
      afterEach(() => { vi.useRealTimers(); });
      const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

      /** A paid channel in the store, last used `idleMs` ago, and a seller started after that. */
      async function restartWithIdleChannel(
        channelId: string,
        idleMs: number,
        { settled = 0n, seed = {}, config = {} }: { settled?: bigint; seed?: Partial<StoredChannel>; config?: Partial<SellerPaymentConfig> } = {},
      ) {
        const seeded = seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
          authMax: SIGNED.toString(), updatedAt: Date.now() - idleMs, ...seed,
        });
        const onChain = (overrides: Record<string, unknown> = {}) =>
          makeOnChainChannel(buyerIdentity, sellerIdentity, { settled, deadline: BigInt(seeded.deadline), ...overrides });
        const mgr = makeFreshManager(config);
        const getSession = vi.spyOn(mgr.channelsClient, 'getSession')
          .mockImplementation(async (id) => onChain({ buyer: store.getChannel(id)!.buyerEvmAddr }));
        const settle = vi.spyOn(mgr.channelsClient, 'settle').mockResolvedValue('0xsettle-hash');
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
        await mgr.validateHydratedChannels();
        return { mgr, onChain, getSession, settle, close };
      }

      /** A buyer's auth on an open channel, without the reserve fields of an opening or a top-up. */
      async function signAuth(channelId: string, cumulativeAmount: bigint): Promise<SpendingAuthPayload> {
        const { reserveSalt: _salt, reserveMaxAmount: _max, reserveDeadline: _deadline, ...auth } =
          await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount });
        return auth;
      }

      // Channels needs no signature at the settled amount, but a colony pool pays its workers from the auth.
      it.each([
        ['unsettled', 0n],
        ['already settled on-chain', SIGNED],
      ])('closes a reloaded %s channel with its stored auth once idle past the close timeout', async (_, settled) => {
        const channelId = makeChannelId(50);
        // Stored without its metadata: filling that in at startup must not restart the idle clock.
        const { mgr, settle, close } = await restartWithIdleChannel(channelId, 13 * HOUR, { settled, seed: { latestMetadata: null } });

        await mgr.checkTimeouts();

        expect(settle).not.toHaveBeenCalled();
        expect(close.mock.calls.map((call) => call.slice(1))).toEqual([[channelId, SIGNED, metadata, storedSig('de')]]);
        expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.SETTLED, settledAmount: SIGNED.toString() });
        expect(mgr.hasSession(buyerIdentity.peerId)).toBe(false);
      });

      it('closes a reloaded channel settled above its stored auth at the settled amount, without that auth', async () => {
        const channelId = makeChannelId(51);
        const settled = SIGNED + 1n;
        const { mgr, close } = await restartWithIdleChannel(channelId, 13 * HOUR, { settled });

        await mgr.checkTimeouts();

        expect(close.mock.calls.map((call) => call.slice(1))).toEqual([[channelId, settled, '0x', '0x']]);
        expect(store.getChannel(channelId)).toMatchObject({ status: CHANNEL_STATUS.SETTLED, settledAmount: settled.toString() });
      });

      it('settles a reloaded channel once at the settle timeout, keeps it open, and closes it at the close timeout', async () => {
        const channelId = makeChannelId(52);
        const { mgr, settle, close } = await restartWithIdleChannel(channelId, 0, { config: { settlementIdleMs: MINUTE, closeIdleMs: 5 * MINUTE } });

        advance(MINUTE - 1);
        await mgr.checkTimeouts();
        expect(settle).not.toHaveBeenCalled();

        advance(1);
        await mgr.checkTimeouts();
        expect(settle.mock.calls.map((call) => call.slice(1))).toEqual([[channelId, SIGNED, metadata, storedSig('de')]]);

        // Past the retry spacing there is still nothing new to settle.
        advance(2 * MINUTE);
        await mgr.checkTimeouts();
        expect(settle).toHaveBeenCalledOnce();
        expect(close).not.toHaveBeenCalled();
        expect(store.getChannel(channelId)!.status).toBe(CHANNEL_STATUS.ACTIVE);

        advance(2 * MINUTE);
        await mgr.checkTimeouts();
        expect(close).toHaveBeenCalledOnce();
      });

      it('leaves an idle channel alone while a request is being served on it', async () => {
        const { mgr, close } = await restartWithIdleChannel(makeChannelId(53), 13 * HOUR);
        mgr.beginBillableRequest(buyerIdentity.peerId);
        await mgr.checkTimeouts();
        expect(close).not.toHaveBeenCalled();

        mgr.endBillableRequest(buyerIdentity.peerId);
        await mgr.checkTimeouts();
        expect(close).toHaveBeenCalledOnce();
      });

      it('leaves a channel alone when its buyer came back while the check was running', async () => {
        const channelId = makeChannelId(54);
        const { mgr, onChain, getSession, settle, close } = await restartWithIdleChannel(channelId, 13 * HOUR);
        // The check lists the channels once, then waits on the chain; the buyer's next request lands meanwhile.
        getSession.mockImplementationOnce(async () => {
          store.updateTokensDelivered(channelId, '1', 1);
          return onChain();
        });
        await mgr.checkTimeouts();
        expect(settle).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();

        advance(12 * HOUR);
        await mgr.checkTimeouts();
        expect(close).toHaveBeenCalledOnce();
      });

      it('leaves a channel alone while a top-up is running on it', async () => {
        const channelId = makeChannelId(55);
        let land!: (hash: string) => void;
        const topUp = vi.spyOn(ChannelsClient.prototype, 'topUp').mockReturnValue(new Promise((resolve) => { land = resolve; }));
        const threshold = vi.spyOn(ChannelsClient.prototype, 'getTopUpSettledThresholdBps').mockResolvedValue(6_500n);
        try {
          const { mgr, onChain, getSession, settle, close } = await restartWithIdleChannel(channelId, 11 * MINUTE, {
            seed: {
              authMax: '1900000', reserveMaxAmount: '4000000',
              latestReserveAuthSig: '0xreserve', latestReserveDeadline: Math.floor(Date.now() / 1000) + 3600,
            },
          });
          await vi.waitFor(() => expect(topUp).toHaveBeenCalledOnce());

          // topUp() settles the signed amount too: a settle() beside it would revert.
          await mgr.checkTimeouts();
          expect(settle).not.toHaveBeenCalled();

          // Nor does a check whose chain read is older than the top-up's receipt.
          let answer!: () => void;
          getSession.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(onChain()); }));
          const check = mgr.checkTimeouts();
          await vi.waitFor(() => expect(answer).toBeDefined());
          land('0xtopup');
          await mgr.waitForTopUp(channelId, 1_000);
          answer();
          await check;
          expect(settle).not.toHaveBeenCalled();

          getSession.mockResolvedValue(onChain({ deposit: 4_000_000n, settled: 1_900_000n }));
          advance(12 * HOUR);
          await mgr.checkTimeouts();
          expect(settle).not.toHaveBeenCalled();
          expect(close.mock.calls.map((call) => call[2])).toEqual([1_900_000n]);
        } finally {
          topUp.mockRestore();
          threshold.mockRestore();
        }
      });

      it('judges the minimum settle amount from the check\'s own chain read', async () => {
        const { mgr, onChain, getSession, settle, close } = await restartWithIdleChannel(makeChannelId(56), 11 * MINUTE, { settled: SIGNED - 1n });
        getSession.mockResolvedValueOnce(onChain()).mockRejectedValue(new Error('rpc unavailable'));
        await mgr.checkTimeouts();
        expect(settle).not.toHaveBeenCalled();

        // The close collects the remainder.
        getSession.mockResolvedValue(onChain());
        advance(12 * HOUR);
        await mgr.checkTimeouts();
        expect(close.mock.calls.map((call) => call[2])).toEqual([SIGNED]);
      });

      it('does not submit an idle settle beside one in flight, even after the settle timeout', async () => {
        const { mgr, settle } = await restartWithIdleChannel(makeChannelId(57), 11 * MINUTE);
        let fail!: (err: Error) => void;
        settle.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));

        const check = mgr.checkTimeouts();
        await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce());
        // The session tracker's timer asks while the check's settle is in flight.
        advance(10 * MINUTE);
        await mgr.settleSession(buyerIdentity.peerId, { settleOnly: true });
        expect(settle).toHaveBeenCalledOnce();
        fail(new Error('execution reverted'));
        await check;

        // It failed a settle timeout ago: due again.
        await mgr.checkTimeouts();
        expect(settle).toHaveBeenCalledTimes(2);
      });

      it.each([['settle', 11 * MINUTE], ['close', 13 * HOUR]])('passes over a channel due for its idle %s while a close is pending on it', async (_, idleMs) => {
        const [closingId, dueId] = [makeChannelId(60), makeChannelId(61)];
        const otherBuyer = createTestIdentity();
        seedChannel(store, dueId, otherBuyer, sellerIdentity, { updatedAt: Date.now() - 13 * HOUR });
        const { mgr, settle, close } = await restartWithIdleChannel(closingId, idleMs);
        let mine!: (hash: string) => void;
        close.mockImplementation((_signer, id) => id === closingId
          ? new Promise((resolve) => { mine = resolve; })
          : Promise.resolve('0xclose-hash'));

        const closing = mgr.settleSession(buyerIdentity.peerId);
        await mgr.checkTimeouts();
        expect(settle).not.toHaveBeenCalled();
        expect(close.mock.calls.map((call) => call[1])).toEqual([closingId, dueId]);
        expect(store.getChannel(dueId)!.status).toBe(CHANNEL_STATUS.SETTLED);

        mine('0xclose-hash');
        await closing;
        expect(store.getChannel(closingId)!.status).toBe(CHANNEL_STATUS.SETTLED);
      });

      it('leaves the close to a returning buyer whose higher close auth waits for the deposit read', async () => {
        const channelId = makeChannelId(62);
        const { mgr, onChain, getSession, close } = await restartWithIdleChannel(channelId, 13 * HOUR, {
          seed: { authMax: '500000', tokensDelivered: '600000' },
        });
        const reads: Array<() => void> = [];
        getSession.mockImplementation(() => new Promise((resolve) => { reads.push(() => resolve(onChain())); }));

        const check = mgr.checkTimeouts();
        await vi.waitFor(() => expect(reads).toHaveLength(1));
        const auth = await signAuth(channelId, 600_000n);
        const closing = mgr.handleCloseChannelRequest(buyerIdentity.peerId, { version: 1, ...auth }, mux);
        await vi.waitFor(() => expect(reads).toHaveLength(2));
        reads[0]!();
        await check;
        expect(close).not.toHaveBeenCalled();

        reads[1]!();
        await vi.waitFor(() => expect(reads).toHaveLength(3));
        reads[2]!();
        expect(await closing).toMatchObject({ status: 'closed', finalAmount: '600000' });
        expect(close.mock.calls.map((call) => call.slice(1))).toEqual([[channelId, 600_000n, auth.metadata, auth.spendingAuthSig]]);
      });

      it('does not repeat a failed settle of the session tracker\'s timer, but settles a higher amount after its own idle time', async () => {
        const channelId = makeChannelId(58);
        const { mgr, settle } = await restartWithIdleChannel(channelId, 11 * MINUTE);
        settle.mockRejectedValueOnce(new Error('execution reverted'));
        await mgr.settleSession(buyerIdentity.peerId, { settleOnly: true });
        await mgr.checkTimeouts();
        expect(settle).toHaveBeenCalledOnce();

        const higher = await signAuth(channelId, SIGNED + 500_000n);
        expect(await mgr.handleSpendingAuth(buyerIdentity.peerId, higher, mux)).toBe('accepted');
        advance(10 * MINUTE);
        await mgr.checkTimeouts();
        expect(settle.mock.calls.map((call) => call[2])).toEqual([SIGNED, SIGNED + 500_000n]);
      });

      it('does not close at zero a channel whose buyer signs its first auth while the check reads the chain', async () => {
        const channelId = makeChannelId(59);
        const { mgr, onChain, getSession, close } = await restartWithIdleChannel(channelId, HOUR, {
          seed: { authMax: '0', latestSpendingAuthSig: null, deadline: Math.floor(Date.now() / 1000) - 60 },
        });
        const reads: Array<() => void> = [];
        getSession.mockClear();
        getSession.mockImplementation(() => new Promise((resolve) => { reads.push(() => resolve(onChain())); }));

        const check = mgr.checkTimeouts();
        await vi.waitFor(() => expect(reads).toHaveLength(1));
        const auth = await signAuth(channelId, 500_000n);
        const accepting = mgr.handleSpendingAuth(buyerIdentity.peerId, auth, mux);
        // The auth is kept; the buyer's reconnect still waits for its own chain read.
        await vi.waitFor(() => expect(reads).toHaveLength(2));
        reads[0]!();
        await check;
        expect(close).not.toHaveBeenCalled();

        reads[1]!();
        expect(await accepting).toBe('accepted');
        await mgr.settleSession(buyerIdentity.peerId);
        expect(close.mock.calls.map((call) => call.slice(1))).toEqual([[channelId, 500_000n, auth.metadata, auth.spendingAuthSig]]);
      });
    });

    describe('accepted amount after a restart', () => {
      const settleParams = (mgr: SellerPaymentManager, id: string) =>
        (mgr as unknown as { _getSettleParams: (id: string) => { amount: bigint; sig: string } })._getSettleParams(id);

      it('starts a reserved channel with nothing accepted, also after a restart', async () => {
        const channelId = makeChannelId(150);
        // The opening ReserveAuth signs the channel, ceiling and deadline, not the amount sent with it.
        const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
        const payload = { ...reserve, cumulativeAmount: '1000000' };
        expect(await manager.handleSpendingAuth(buyerIdentity.peerId, payload, mux)).toBe('reserved');

        expect(manager.getAcceptedCumulative(channelId)).toBe(0n);
        const stored = store.getChannel(channelId)!;
        expect(stored.authMax).toBe('0');
        expect(stored.latestSpendingAuthSig).toBeNull();

        const mgr = makeFreshManager();
        expect(mgr.getAcceptedCumulative(channelId)).toBe(0n);
        expect(settleParams(mgr, channelId).amount).toBe(0n);
      });

      it('after a restart accepts only an amount the buyer signed', () => {
        const channelId = makeChannelId(151);
        // A row with an amount but no SpendingAuth, as an older version wrote it.
        seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
          authMax: '1000000', tokensDelivered: '0', latestSpendingAuthSig: null,
        });

        const mgr = makeFreshManager();
        expect(mgr.getAcceptedCumulative(channelId)).toBe(0n);
        expect(settleParams(mgr, channelId).amount).toBe(0n);
      });

      it('after a restart accepts only an amount the buyer signed on a one-off channel', () => {
        const channelId = makeChannelId(152);
        seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
          channelKind: CHANNEL_KIND.ONE_OFF, authMax: '1000000', tokensDelivered: '0', latestSpendingAuthSig: null,
        });

        const mgr = makeFreshManager();
        expect(mgr.getAcceptedCumulative(channelId)).toBe(0n);
        expect(settleParams(mgr, channelId).amount).toBe(0n);
      });

      it('keeps a signed amount after a restart', async () => {
        const channelId = makeChannelId(153);
        const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
        expect(await manager.handleSpendingAuth(buyerIdentity.peerId, reserve, mux)).toBe('reserved');
        const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 400_000n });
        expect(await manager.handleSpendingAuth(buyerIdentity.peerId, auth, mux)).toBe('accepted');
        expect(manager.getAcceptedCumulative(channelId)).toBe(400_000n);

        const mgr = makeFreshManager();
        expect(mgr.getAcceptedCumulative(channelId)).toBe(400_000n);
        expect(settleParams(mgr, channelId)).toMatchObject({ amount: 400_000n, sig: auth.spendingAuthSig });
      });

      it('stores an adopted buyer close auth with its own amount', async () => {
        const channelId = makeChannelId(154);
        // A row with an amount but no SpendingAuth, as an older version wrote it.
        seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
          authMax: '1000000', tokensDelivered: '0', latestSpendingAuthSig: null,
        });
        const mgr = makeFreshManager();
        vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 0n }));
        vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
        const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 400_000n });

        const result = await mgr.handleCloseChannelRequest(buyerIdentity.peerId, {
          version: 1,
          channelId,
          cumulativeAmount: auth.cumulativeAmount,
          metadataHash: auth.metadataHash,
          metadata: auth.metadata,
          spendingAuthSig: auth.spendingAuthSig,
        }, mux);

        expect(result).toMatchObject({ status: 'closed', finalAmount: '400000' });
        const stored = store.getChannel(channelId)!;
        expect(stored.latestSpendingAuthSig).toBe(auth.spendingAuthSig);
        expect(stored.authMax).toBe('400000');
      });

      it('stores an adopted buyer close auth as one amount, signature and metadata', async () => {
        const channelId = makeChannelId(155);
        const held = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount: 600_000n });
        seedChannel(store, channelId, buyerIdentity, sellerIdentity, {
          authMax: held.cumulativeAmount, tokensDelivered: '600000',
          latestBuyerSig: held.spendingAuthSig, latestSpendingAuthSig: held.spendingAuthSig, latestMetadata: held.metadata,
        });
        const mgr = makeFreshManager();
        // The chain has settled more than the held auth, so startup drops that auth from memory.
        vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 800_000n }));
        const close = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
        await mgr.validateHydratedChannels();
        expect(settleParams(mgr, channelId).amount).toBe(0n);

        const auth = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, {
          cumulativeAmount: 400_000n, cumulativeInputTokens: 7n,
        });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const pending = mgr.handleCloseChannelRequest(buyerIdentity.peerId, {
            version: 1,
            channelId,
            cumulativeAmount: auth.cumulativeAmount,
            metadataHash: auth.metadataHash,
            metadata: auth.metadata,
            spendingAuthSig: auth.spendingAuthSig,
          }, mux);
          await vi.advanceTimersByTimeAsync(5_000);
          // The settled 800000 is more than either auth covers: the seller asks for the rest instead of closing.
          expect(await pending).toMatchObject({ status: 'rejected', code: 'pending_auth', requiredCumulativeAmount: '800000' });
        } finally {
          vi.useRealTimers();
        }
        expect(close).not.toHaveBeenCalled();

        const stored = store.getChannel(channelId)!;
        expect({ authMax: stored.authMax, sig: stored.latestSpendingAuthSig, metadata: stored.latestMetadata })
          .toEqual({ authMax: '400000', sig: auth.spendingAuthSig, metadata: auth.metadata });
      });
    });
  });

  describe('settleSession idle-settle skip logic', () => {
    async function seedAcceptedAuth(
      mgr: SellerPaymentManager,
      channelId: string,
      cumulativeAmount: bigint,
    ): Promise<void> {
      const reserve = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { isReserve: true });
      await mgr.handleSpendingAuth(buyerIdentity.peerId, reserve, mux);
      const spend = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount });
      await mgr.handleSpendingAuth(buyerIdentity.peerId, spend, mux);
    }

    it('skips idle settle when localAmount equals on-chain settled (stale re-settle)', async () => {
      const channelId = makeChannelId(50);
      await seedAcceptedAuth(manager, channelId, 100_000n);

      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 100_000n }),
      );
      const settleSpy = vi.spyOn(manager.channelsClient, 'settle').mockResolvedValue('0xsettle-hash');

      await manager.settleSession(buyerIdentity.peerId, { settleOnly: true });

      expect(manager.channelsClient.getSession).toHaveBeenCalledWith(channelId);
      expect(settleSpy).not.toHaveBeenCalled();
      // Channel stays alive so the buyer can resume
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
    });

    it('skips idle settle when delta is below minSettleDelta', async () => {
      const channelId = makeChannelId(51);
      const customConfig: SellerPaymentConfig = {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
        minSettleDelta: '5000',
      };
      const mgr = new SellerPaymentManager(sellerIdentity, customConfig, store);
      vi.spyOn(mgr.channelsClient, 'reserve').mockResolvedValue('0xreserve-hash');

      await seedAcceptedAuth(mgr, channelId, 104_000n);
      const getSessionSpy = vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        // delta = 104000 - 100000 = 4000 < 5000 → skip
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 100_000n }),
      );
      const settleSpy = vi.spyOn(mgr.channelsClient, 'settle').mockResolvedValue('0xsettle-hash');

      await mgr.settleSession(buyerIdentity.peerId, { settleOnly: true });
      // Second tick with no new requests: cache must short-circuit so we
      // don't burn an RPC every idle interval until the delta crosses the
      // threshold. Regression guard for the dust-skip caching gap.
      vi.useFakeTimers({ now: Date.now() + 600_000, toFake: ['Date'] });
      try {
        await mgr.settleSession(buyerIdentity.peerId, { settleOnly: true });
      } finally {
        vi.useRealTimers();
      }

      expect(settleSpy).not.toHaveBeenCalled();
      expect(getSessionSpy).toHaveBeenCalledOnce();
      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
    });

    it('proceeds with idle settle when delta is at or above minSettleDelta', async () => {
      const channelId = makeChannelId(52);
      const customConfig: SellerPaymentConfig = {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
        minSettleDelta: '5000',
      };
      const mgr = new SellerPaymentManager(sellerIdentity, customConfig, store);
      vi.spyOn(mgr.channelsClient, 'reserve').mockResolvedValue('0xreserve-hash');

      await seedAcceptedAuth(mgr, channelId, 105_000n);
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        // delta = 105000 - 100000 = 5000 == min → settle proceeds
        makeOnChainChannel(buyerIdentity, sellerIdentity, { settled: 100_000n }),
      );
      const settleSpy = vi.spyOn(mgr.channelsClient, 'settle').mockResolvedValue('0xsettle-hash');

      await mgr.settleSession(buyerIdentity.peerId, { settleOnly: true });

      expect(settleSpy).toHaveBeenCalledOnce();
      const [, calledChannelId, calledAmount] = settleSpy.mock.calls[0]!;
      expect(calledChannelId).toBe(channelId);
      expect(calledAmount).toBe(105_000n);
    });

    it('close path ignores minSettleDelta and still settles tiny deltas', async () => {
      const channelId = makeChannelId(53);
      const customConfig: SellerPaymentConfig = {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
        minSettleDelta: '1000000', // absurdly high
      };
      const mgr = new SellerPaymentManager(sellerIdentity, customConfig, store);
      vi.spyOn(mgr.channelsClient, 'reserve').mockResolvedValue('0xreserve-hash');
      const closeSpy = vi.spyOn(mgr.channelsClient, 'close').mockResolvedValue('0xclose-hash');
      const getSessionSpy = vi.spyOn(mgr.channelsClient, 'getSession');

      await seedAcceptedAuth(mgr, channelId, 101_000n);

      // Not settleOnly — close path
      await mgr.settleSession(buyerIdentity.peerId, {});

      expect(closeSpy).toHaveBeenCalledOnce();
      // close path never consults on-chain state for the dust check
      expect(getSessionSpy).not.toHaveBeenCalled();
    });
  });

  describe('on-chain session recovery with a pending close request', () => {
    // Reserve fields absent is what routes handleSpendingAuth into recovery.
    async function buildRecoveryAuth(channelId: string, cumulativeAmount: bigint) {
      const payload = await buildSpendingAuth(buyerIdentity, sellerIdentity, channelId, { cumulativeAmount });
      delete (payload as Record<string, unknown>).reserveSalt;
      delete (payload as Record<string, unknown>).reserveMaxAmount;
      delete (payload as Record<string, unknown>).reserveDeadline;
      return payload;
    }

    it('recovers a clean active channel', async () => {
      const channelId = makeChannelId(0x41);
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity) as never,
      );

      await manager.handleSpendingAuth(buyerIdentity.peerId, await buildRecoveryAuth(channelId, 900_000n), mux);

      expect(mux.sentAuthAcks.length).toBe(1);
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(true);
    });

    it('refuses recovery when the buyer has requested close on-chain', async () => {
      const channelId = makeChannelId(0x42);
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, {
          closeRequestedAt: BigInt(Math.floor(Date.now() / 1000) - 3600),
        }) as never,
      );

      await manager.handleSpendingAuth(buyerIdentity.peerId, await buildRecoveryAuth(channelId, 900_000n), mux);

      expect(mux.sentAuthAcks.length).toBe(0);
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
      expect(store.getChannel(channelId)).toBeNull();
    });

    it('refuses recovery even while the grace period is still running', async () => {
      const channelId = makeChannelId(0x43);
      vi.spyOn(manager.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, {
          closeRequestedAt: BigInt(Math.floor(Date.now() / 1000)),
        }) as never,
      );

      await manager.handleSpendingAuth(buyerIdentity.peerId, await buildRecoveryAuth(channelId, 900_000n), mux);

      expect(mux.sentAuthAcks.length).toBe(0);
      expect(manager.hasSession(buyerIdentity.peerId)).toBe(false);
    });

    it('recovers a close-pending channel when serveWhileClosePending is set', async () => {
      const channelId = makeChannelId(0x44);
      const optInConfig: SellerPaymentConfig = {
        rpcUrl: 'http://127.0.0.1:8545',
        channelsContractAddress: CONTRACT_ADDR,
        chainId: CHAIN_ID,
        dataDir: tempDir,
        serveWhileClosePending: true,
      };
      const mgr = new SellerPaymentManager(sellerIdentity, optInConfig, store);
      vi.spyOn(mgr.channelsClient, 'getSession').mockResolvedValue(
        makeOnChainChannel(buyerIdentity, sellerIdentity, {
          closeRequestedAt: BigInt(Math.floor(Date.now() / 1000) - 3600),
        }) as never,
      );

      await mgr.handleSpendingAuth(buyerIdentity.peerId, await buildRecoveryAuth(channelId, 900_000n), mux);

      expect(mux.sentAuthAcks.length).toBe(1);
      expect(mgr.hasSession(buyerIdentity.peerId)).toBe(true);
    });
  });
});
