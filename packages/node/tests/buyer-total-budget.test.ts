import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, TypedDataEncoder, Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeOneOffChannelPlan, type SpendingAuthPayload } from '@antseed/protocol/messages';
import {
  computeChannelId,
  encodeMetadata,
  makeChannelsDomain,
  RESERVE_AUTH_TYPES,
  SPENDING_AUTH_TYPES,
  signReserveAuth,
  signSpendingAuth,
  ZERO_METADATA,
  ZERO_METADATA_HASH,
} from '@antseed/protocol/signatures';
import { AntseedNode } from '../src/node.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import type { ChannelInfo, ChannelsClient } from '../src/payments/evm/channels-client.js';
import { reconcileStoredChannels } from '@antseed/buyer-core';
import type { DepositsClient } from '../src/payments/evm/deposits-client.js';
import { CHANNEL_STATUS, ChannelStore } from '../src/payments/channel-store.js';
import { toPeerId } from '../src/types/peer.js';

/** The buyer's cap on what all its channels may cost in total ($0.50), and its reserve step ($0.30). */
const CAP = 500_000n;
const STEP = 300_000n;
const SELLER_A = toPeerId('aa'.repeat(20));
const SELLER_B = toPeerId('bb'.repeat(20));
const OPEN = 1;
const CLOSED = 2;
const NO_CHANNEL = { buyer: `0x${'00'.repeat(20)}`, seller: `0x${'00'.repeat(20)}`, deposit: 0n, settled: 0n, status: 0 };

describe('total budget of a buyer (maxTotalBudgetUsdc)', () => {
  let dir: string;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let sent: SpendingAuthPayload[];
  /** What the chain says of each channel; one not listed cannot be read. */
  let chain: Map<string, Partial<ChannelInfo>>;
  let deposits: () => Promise<{ available: bigint; reserved: bigint }>;
  /** What the finalized block says of a channel, where the latest one says something else. */
  let finalized: Map<string, Partial<ChannelInfo>>;
  /** The time of the block read, in seconds. */
  let blockTime: () => number;
  /** Runs before each chain read of a channel. */
  let beforeRead: (channelId: string) => Promise<void> | void;
  const wallet = Wallet.createRandom();
  const identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet };
  const conn = { send: vi.fn(), sendControlFrame: vi.fn() } as unknown as Parameters<BuyerPaymentNegotiator['applyExternalSpendingAuth']>[1] & Record<'send' | 'sendControlFrame', ReturnType<typeof vi.fn>>;
  const mux = { sendSpendingAuth: (payload: SpendingAuthPayload) => { sent.push(payload); } } as unknown as PaymentMux;

  /** A chain reader for the budget. Callable itself, and with `getSessionWithBlockTime`, as earlier buyers take it. */
  const chainReader = (read: (channelId: string, blockNumber?: number) => Promise<ChannelInfo>) => Object.assign((channelId: string) => read(channelId), {
    getSession: read,
    getFinalizedBlock: async () => ({ number: 1, timeSec: blockTime() }),
    getSessionWithBlockTime: async (channelId: string) => {
      const blockTimeSec = blockTime();
      return { channel: await read(channelId), blockTimeSec };
    },
  });

  /** A buyer process on the same store: calling it again is a restart. */
  function startBuyer(overrides: Partial<BuyerPaymentConfig> = {}): void {
    manager = new BuyerPaymentManager(identity as never, {
      rpcUrl: 'http://127.0.0.1:1',
      depositsContractAddress: `0x${'dd'.repeat(20)}`,
      channelsContractAddress: `0x${'cc'.repeat(20)}`,
      usdcAddress: `0x${'ee'.repeat(20)}`,
      identityRegistryAddress: `0x${'ff'.repeat(20)}`,
      chainId: 31337,
      defaultAuthDurationSecs: 900,
      maxPerRequestUsdc: 1_000_000n,
      maxReserveAmountUsdc: STEP,
      maxTotalBudgetUsdc: CAP,
      dataDir: dir,
      ...overrides,
    }, store);
    vi.spyOn(manager, 'getBalance').mockImplementation(() => deposits());
    // Optional, so that these tests run (and fail) on a buyer without the setting.
    manager.setChannelReader?.(chainReader(async (channelId, blockNumber) => {
      await beforeRead(channelId);
      const channel = (blockNumber === undefined ? undefined : finalized.get(channelId)) ?? chain.get(channelId);
      if (!channel) throw new Error('RPC unavailable');
      return { buyer: wallet.address, seller: `0x${'22'.repeat(20)}`, deposit: STEP, settled: 0n, ...channel } as ChannelInfo;
    }));
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'buyer-total-budget-'));
    store = new ChannelStore(dir);
    sent = [];
    chain = new Map();
    finalized = new Map();
    deposits = async () => ({ available: 100_000_000n, reserved: 0n });
    beforeRead = () => {};
    blockTime = () => Math.floor(Date.now() / 1000);
    startBuyer();
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function open(seller: string, reserve = STEP): Promise<string> {
    const channelId = await manager.authorizeSpending(seller, mux, 10_000n, reserve);
    await manager.handleAuthAck(seller, { channelId });
    return channelId;
  }

  /** The seller's catch-up prompt: the buyer signs up to `amount`, within its limits. */
  const prompt = (seller: string, channelId: string, amount: bigint): Promise<void> => manager.handleNeedAuth(seller, {
    channelId, requiredCumulativeAmount: amount.toString(), currentAcceptedCumulative: '0', deposit: STEP.toString(),
  }, mux);

  /** Gives a claim back whose signature was not sent (a plain function before claims could be committed). */
  const giveBack = (claim: unknown): void => {
    if (typeof claim === 'function') claim();
    else (claim as { release(): void }).release();
  };

  const removeRow = (channelId: string): void => {
    (store as unknown as { _db: { prepare(sql: string): { run(id: string): void } } })._db.prepare('DELETE FROM payment_channels WHERE session_id = ?').run(channelId);
  };

  /** A promise and the function that resolves it. */
  function gate(): { opened: Promise<void>; open: () => void } {
    let open = (): void => {};
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { opened, open };
  }

  /** Runs `attempt`, which must be refused for the budget with nothing sent. */
  async function expectRefused(attempt: () => Promise<unknown>, code = 'buyer-budget-too-low'): Promise<void> {
    const before = sent.length;
    const frames = conn.send.mock.calls.length + conn.sendControlFrame.mock.calls.length;
    await expect(attempt()).rejects.toMatchObject({ code });
    expect(sent).toHaveLength(before);
    // A header is sent over the connection itself.
    expect(conn.send.mock.calls.length + conn.sendControlFrame.mock.calls.length).toBe(frames);
  }

  it('opens reserves up to the cap and refuses the one that would pass it', async () => {
    await open(SELLER_A);
    await expectRefused(() => open(SELLER_B, 200_001n));
    await open(SELLER_B, 200_000n);
    expect(sent.map((auth) => auth.reserveMaxAmount)).toEqual(['300000', '200000']);
  });

  it('refuses a top-up that would pass the cap and signs one that fits', async () => {
    const channelId = await open(SELLER_A);
    await expectRefused(() => manager.topUpReserve(SELLER_A, mux));
    expect(manager.getReserveCeiling(SELLER_A)).toBe(STEP);

    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await manager.topUpReserve(SELLER_A, mux);
    expect(sent.at(-1)).toMatchObject({ channelId, reserveMaxAmount: '600000' });
  });

  it('shrinks a load-sized top-up to what the cap leaves', async () => {
    startBuyer({ maxTotalBudgetUsdc: 1_000_000n });
    const channelId = await open(SELLER_A);
    manager.beginPaidRequest(SELLER_A);
    manager.recordDeliveredResponse(SELLER_A, 'served', { costUsdc: 250_000n });
    await manager.signPerRequestAuth(SELLER_A, { inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), requestId: 'served' });
    await manager.topUpReserve(SELLER_A, mux);
    // Load asks for 500,000 more, which fits.
    expect(sent.at(-1)).toMatchObject({ channelId, reserveMaxAmount: '800000' });

    startBuyer({ maxTotalBudgetUsdc: 1_200_000n });
    manager.beginPaidRequest(SELLER_A);
    vi.spyOn(manager as unknown as { _inFlightHeadroom: () => bigint }, '_inFlightHeadroom').mockReturnValue(900_000n);
    chain.set(channelId, { status: OPEN, deposit: 800_000n });
    await manager.reconcileReserveAmount(SELLER_A, 800_000n);
    await manager.topUpReserve(SELLER_A, mux);
    expect(sent.at(-1)).toMatchObject({ channelId, reserveMaxAmount: '1200000' });
  });

  it('signs no SpendingAuth past the cap on reserves opened before it was set', async () => {
    startBuyer({ maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: 400_000n });
    const [a, b] = [await open(SELLER_A, 400_000n), await open(SELLER_B, 400_000n)];
    startBuyer();

    await prompt(SELLER_A, a, 350_000n);
    await prompt(SELLER_B, b, 350_000n);
    expect(manager.getCumulativeAmount(SELLER_A)).toBe(350_000n);
    expect(manager.getCumulativeAmount(SELLER_B)).toBe(150_000n);

    const before = sent.length;
    await prompt(SELLER_B, b, 400_000n);
    manager.recordDeliveredResponse(SELLER_A, 'served', { costUsdc: 20_000n });
    const { payload } = await manager.signPerRequestAuth(SELLER_A, { inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), requestId: 'served' });
    expect(sent).toHaveLength(before);
    expect(payload.cumulativeAmount).toBe('350000');
    // Closing re-signs what is signed already.
    expect((await manager.buildCloseChannelRequest(SELLER_B)).cumulativeAmount).toBe('150000');
  });

  it('counts sellers negotiated in parallel against each other', async () => {
    const outcomes = await Promise.allSettled([open(SELLER_A), open(SELLER_B)]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(sent).toHaveLength(1);
  });

  describe('when a channel is replaced', () => {
    let first: string;
    beforeEach(async () => {
      first = await open(SELLER_A);
      await prompt(SELLER_A, first, 100_000n);
    });

    it('keeps counting its reserve while the chain shows it open or cannot be read', async () => {
      manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
      await expectRefused(() => open(SELLER_A));
      chain.set(first, { status: OPEN });
      await expectRefused(() => open(SELLER_A));
    });

    it('does not take a seller\'s word that it closed the channel, or for how much', async () => {
      chain.set(first, { status: OPEN });
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 0n);
      await expectRefused(() => open(SELLER_A));
    });

    it('counts what it settled once the chain shows it closed, also after a restart', async () => {
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 0n);
      chain.set(first, { status: CLOSED, settled: 100_000n });
      startBuyer({ maxReserveAmountUsdc: CAP });
      await expectRefused(() => open(SELLER_A, 400_001n));
      await open(SELLER_A, 400_000n);
      expect(sent.at(-1)?.reserveMaxAmount).toBe('400000');
    });
  });

  it('frees a reserve that never opened once its signature can no longer be used', async () => {
    const never = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(never, NO_CHANNEL);
    await expectRefused(() => open(SELLER_B));

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60_000 });
    await open(SELLER_B);
    expect(sent.at(-1)?.reserveMaxAmount).toBe('300000');
  });

  it('keeps a reserve that never opened counted while this machine\'s clock runs ahead of the chain\'s', async () => {
    const start = Math.floor(Date.now() / 1000);
    const never = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    const deadline = store.getChannel(never)!.latestReserveDeadline!;
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(never, NO_CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60_000 });
    for (const time of [() => start, () => deadline, () => { throw new Error('RPC unavailable'); }]) {
      blockTime = time;
      await expectRefused(() => open(SELLER_B));
      startBuyer();
      await expectRefused(() => open(SELLER_B));
    }
    blockTime = () => deadline + 60 * 60 + 1;
    await open(SELLER_B);
    expect(sent.at(-1)?.reserveMaxAmount).toBe('300000');
  });

  it('counts a closed channel with its whole reserve until the close is final', async () => {
    const channelId = await open(SELLER_A);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 10_000n);
    chain.set(channelId, { status: CLOSED, settled: 10_000n });
    finalized.set(channelId, { status: OPEN });
    await expectRefused(() => open(SELLER_B));
    // The close was reorganized away.
    chain.set(channelId, { status: OPEN });
    await expectRefused(() => open(SELLER_B));

    chain.set(channelId, { status: CLOSED, settled: 10_000n });
    finalized.clear();
    blockTime = () => { throw new Error('finalized block unavailable'); };
    await expectRefused(() => open(SELLER_B));
    blockTime = () => Math.floor(Date.now() / 1000);
    expect(await manager.reserveBudgetLeft()).toBe(CAP - 10_000n);
  });

  it('keeps a reserve that can still land counted when a close shows up only between two reads', async () => {
    const never = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(never, NO_CHANNEL);
    finalized.set(never, NO_CHANNEL);
    let reads = 0;
    beforeRead = () => { chain.set(never, ++reads === 2 ? { status: CLOSED } : NO_CHANNEL); };
    await expectRefused(() => open(SELLER_B));
    await expectRefused(() => open(SELLER_B));
  });

  it('counts a channel again when a new reserve is signed for it', async () => {
    const never = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(never, NO_CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60_000 });
    expect(await manager.reserveBudgetLeft?.()).toBe(CAP);
    await manager.claimReserveBudget(never, STEP);
    store.upsertChannel({ ...store.getChannel(never)!, status: CHANNEL_STATUS.ACTIVE, deadline: Math.floor(Date.now() / 1000) + 900 });
    await expectRefused(() => open(SELLER_B));
  });

  it('does not replay a pending top-up that landed while the budget was checked', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await open(SELLER_A);
    await manager.topUpReserve(SELLER_A, mux);
    let landed = false;
    deposits = async () => {
      if (!landed) {
        landed = true;
        await manager.reconcileReserveAmount(SELLER_A, 2n * STEP);
      }
      return { available: 100_000_000n, reserved: 0n };
    };
    const before = sent.length;
    await expect(manager.resendPendingReserveAuth(SELLER_A, mux)).rejects.toThrow();
    expect(sent).toHaveLength(before);
    expect(manager.hasPendingReserveAuth(SELLER_A)).toBe(false);
  });

  it('refuses to replay a pending top-up that passes a cap set later', async () => {
    startBuyer({ maxTotalBudgetUsdc: undefined });
    await open(SELLER_A);
    await manager.topUpReserve(SELLER_A, mux);
    startBuyer();
    await expectRefused(() => manager.resendPendingReserveAuth(SELLER_A, mux));
  });

  it('counts a one-off video channel with its whole price', async () => {
    const video = {
      context: { sellerPeerId: SELLER_B, service: 'video-model', provider: 'venice', serviceApiProtocol: 'venice-video', unitLimits: { video_generations: 1 } },
      requestFacts: { kind: 'video', video: { protocol: 'venice-video', action: 'create' } },
      unitModel: { version: 1, components: [{ unit: 'video_generations', priceUsd: 0.25 }] },
      estimatedCostUsdc: 250_000n,
    } as never;
    const create = (requestId: string): Promise<string> => {
      manager.trackRequestBilling(requestId, video);
      return manager.openOneOffChannel(SELLER_B, requestId, computeOneOffChannelPlan(250_000n, 1_000_000n, 6_500n), mux);
    };
    // An opening that fails on its balance read leaves nothing counted.
    deposits = async () => { throw new Error('RPC unavailable'); };
    await expectRefused(() => create('video-0'), 'chain-rpc-unavailable');
    deposits = async () => ({ available: 100_000_000n, reserved: 0n });
    await create('video-1');
    await create('video-2');
    await expectRefused(() => create('video-3'));
  });

  it('refuses every reserve while the deposits cannot be read', async () => {
    startBuyer({ maxTotalBudgetUsdc: 10_000_000n });
    await open(SELLER_A);
    deposits = async () => { throw new Error('RPC unavailable'); };
    await expectRefused(() => manager.topUpReserve(SELLER_A, mux), 'chain-rpc-unavailable');
    await expectRefused(() => open(SELLER_B), 'chain-rpc-unavailable');
  });

  it('changes nothing when it is not set', async () => {
    startBuyer({ maxTotalBudgetUsdc: undefined });
    deposits = async () => { throw new Error('RPC unavailable'); };
    await open(SELLER_A);
    await manager.topUpReserve(SELLER_A, mux);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    await open(SELLER_A);
    await open(SELLER_B);
    expect(sent.map((auth) => auth.reserveMaxAmount)).toEqual(['300000', '600000', '300000', '300000']);
  });

  function startNegotiator(channels: object | null = chainReader(async (channelId) => ({ ...NO_CHANNEL, ...chain.get(channelId) }) as ChannelInfo), onChainReadFailure?: () => void): BuyerPaymentNegotiator {
    const depositsClient = { getBuyerBalance: () => deposits() } as unknown as DepositsClient;
    vi.spyOn(manager, 'isLockConfirmed').mockReturnValue(true);
    return new BuyerPaymentNegotiator(identity as never, manager, depositsClient, channels as ChannelsClient | null, store, { onChainReadFailure }, { emit: () => true });
  }
  const peer = { peerId: SELLER_B, lastSeen: 0, providers: ['openai'] } as never;
  const SALT = `0x${'44'.repeat(32)}`;
  const EXTERNAL = computeChannelId(wallet.address, `0x${SELLER_B}`, SALT);
  const channelsDomain = makeChannelsDomain(31337, `0x${'cc'.repeat(20)}`);
  /** A header signed by this wallet elsewhere: with a salt as a ReserveAuth, unless `fields` say otherwise. */
  const signedElsewhere = (fields: Partial<Record<keyof SpendingAuthPayload, unknown>>): string => {
    const header = {
      channelId: EXTERNAL, cumulativeAmount: '0', metadataHash: `0x${'00'.repeat(32)}`, metadata: '0x', spendingAuthSig: `0x${'33'.repeat(65)}`,
      reserveSalt: SALT, reserveDeadline: Math.floor(Date.now() / 1000) + 900, ...fields,
    } as SpendingAuthPayload;
    const maxAmount = header.reserveMaxAmount ?? header.cumulativeAmount;
    if (header.reserveSalt && !('spendingAuthSig' in fields) && /^\d+$/.test(String(maxAmount)) && Number.isSafeInteger(header.reserveDeadline)) {
      const message = { channelId: header.channelId, maxAmount: BigInt(maxAmount), deadline: BigInt(header.reserveDeadline!) };
      header.spendingAuthSig = wallet.signingKey.sign(TypedDataEncoder.hash(channelsDomain, RESERVE_AUTH_TYPES, message)).serialized;
    }
    return btoa(JSON.stringify(header));
  };
  const NO_METADATA = { metadataHash: keccak256('0x'), metadata: '0x' };
  /** The two signatures of the reserve batch of such a header, by this wallet unless `signer` is another. */
  const signSpend = (channelId: string, cumulativeAmount: string, signer = wallet): string => (
    signer.signingKey.sign(TypedDataEncoder.hash(channelsDomain, SPENDING_AUTH_TYPES, { channelId, cumulativeAmount: BigInt(cumulativeAmount), metadataHash: NO_METADATA.metadataHash })).serialized
  );
  const batch = (maxAmount: string, cumulativeAmount: string, { channelId = EXTERNAL, deadline = Math.floor(Date.now() / 1000) + 900 } = {}) => ({
    cumulativeAmount, ...NO_METADATA, maxAmount, deadline,
    spendingAuthSig: /^\d+$/.test(cumulativeAmount) ? signSpend(channelId, cumulativeAmount) : `0x${'55'.repeat(65)}`,
    reserveAuthSig: /^\d+$/.test(maxAmount)
      ? wallet.signingKey.sign(TypedDataEncoder.hash(channelsDomain, RESERVE_AUTH_TYPES, { channelId, maxAmount: BigInt(maxAmount), deadline: BigInt(deadline) })).serialized
      : `0x${'66'.repeat(65)}`,
  });

  /** Runs with a real seller on its own store and on `chain`. What the buyer sends it is in `sent`; `apply` sends it a header. */
  async function withRealSeller(run: (real: {
    seller: SellerPaymentManager; sellerPeerId: ReturnType<typeof toPeerId>; sellerMux: PaymentMux; buyerMux: PaymentMux; channelId: string;
    salt: string; deadline: number; answers: Array<Promise<string>>; apply: (fields: object) => Promise<void>;
    signReserve: (maxAmount: bigint) => Promise<string>; signSpend: (cumulativeAmount: bigint) => Promise<string>;
  }) => Promise<void>): Promise<void> {
    const sellerWallet = Wallet.createRandom();
    const sellerPeerId = toPeerId(sellerWallet.address.slice(2).toLowerCase());
    const sellerDir = mkdtempSync(join(tmpdir(), 'buyer-total-budget-seller-'));
    const sellerStore = new ChannelStore(sellerDir);
    try {
      const salt = SALT;
      const channelId = computeChannelId(wallet.address, sellerWallet.address, salt);
      const deadline = Math.floor(Date.now() / 1000) + 900;
      const answers: Array<Promise<string>> = [];
      const sellerMux = {
        sendAuthAck: (payload: { channelId: string }) => { void manager.handleAuthAck(sellerPeerId, payload); },
        sendNeedAuth: vi.fn(),
      } as unknown as PaymentMux;
      const seller = new SellerPaymentManager(
        { peerId: sellerPeerId, wallet: sellerWallet } as never,
        { rpcUrl: 'http://127.0.0.1:1', channelsContractAddress: `0x${'cc'.repeat(20)}`, chainId: 31337, dataDir: sellerDir },
        sellerStore,
        () => sellerMux,
      );
      vi.spyOn(seller.channelsClient, 'resolveReadAddress').mockResolvedValue({ address: `0x${'cc'.repeat(20)}`, resolved: true });
      vi.spyOn(seller.channelsClient, 'reserve').mockImplementation(async (_s, buyer, _salt, maxAmount) => {
        chain.set(channelId, { buyer, seller: sellerWallet.address, deposit: maxAmount, settled: 0n, status: OPEN });
        return '0xreserve';
      });
      vi.spyOn(seller.channelsClient, 'getSession').mockImplementation(async (id) => ({
        ...NO_CHANNEL, metadataHash: ZERO_METADATA_HASH, deadline: BigInt(deadline), settledAt: 0n, closeRequestedAt: 0n,
        ...(chain.get(id) ?? {}),
      }) as ChannelInfo);
      const buyerMux = {
        sendSpendingAuth: (payload: SpendingAuthPayload) => {
          sent.push(payload);
          answers.push(seller.handleSpendingAuth(identity.peerId, payload, sellerMux).then((answer) => {
            if (answer === 'rejected') manager.markRejected(sellerPeerId);
            return answer;
          }));
        },
      } as unknown as PaymentMux;
      const apply = async (fields: object): Promise<void> => {
        const negotiator = new BuyerPaymentNegotiator(
          identity as never, manager,
          { getBuyerBalance: () => deposits() } as unknown as DepositsClient,
          chainReader(async (id) => ({ ...NO_CHANNEL, ...chain.get(id) }) as ChannelInfo) as unknown as ChannelsClient,
          store, {}, { emit: () => true },
        );
        vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(buyerMux as never);
        await negotiator.applyExternalSpendingAuth({ peerId: sellerPeerId, lastSeen: 0, providers: ['openai'] } as never, conn, btoa(JSON.stringify({
          channelId, cumulativeAmount: '0', metadataHash: ZERO_METADATA_HASH, metadata: encodeMetadata(ZERO_METADATA), ...fields,
        })));
      };
      await run({
        seller, sellerPeerId, sellerMux, buyerMux, channelId, salt, deadline, answers, apply,
        signReserve: (maxAmount) => signReserveAuth(wallet, channelsDomain, { channelId, maxAmount, deadline: BigInt(deadline) }),
        signSpend: (cumulativeAmount) => signSpendingAuth(wallet, channelsDomain, { channelId, cumulativeAmount, metadataHash: ZERO_METADATA_HASH }),
      });
    } finally {
      sellerStore.close();
      rmSync(sellerDir, { recursive: true, force: true });
    }
  }

  it('refuses to send a reserve signed elsewhere that would pass the cap', async () => {
    await open(SELLER_A);
    const negotiator = startNegotiator();
    const header = signedElsewhere({ reserveMaxAmount: '200001' });
    await expect(negotiator.applyExternalSpendingAuth(peer, conn, header)).rejects.toMatchObject({ code: 'buyer-budget-too-low' });
    expect(store.getChannel(EXTERNAL)).toBeNull();
  });

  it.each([
    { part: 'final reserve', header: { reserveMaxAmount: '200000', oneOffRequestId: 'video', reserveBatch: batch('2000000', '0') } },
    { part: 'spend', header: { reserveMaxAmount: '200000', reserveBatch: batch('200000', '1300000') } },
  ])('refuses a batch signed elsewhere whose $part passes the cap', async ({ header }) => {
    await expect(startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere(header))).rejects.toMatchObject({ code: 'buyer-budget-too-low' });
    expect(store.getChannel(EXTERNAL)).toBeNull();
  });

  it('counts a batch signed elsewhere in full, also after a restart', async () => {
    const reserveBatch = batch('400000', '50000');
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000', reserveBatch }));
    expect(store.getChannel(EXTERNAL)).toMatchObject({ reserveMaxAmount: '400000', latestReserveAuthSig: reserveBatch.reserveAuthSig, authMax: '50000', latestSpendingAuthSig: reserveBatch.spendingAuthSig });
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(100_000n);
  });

  it('refuses a header whose amounts are no numbers', async () => {
    await expect(startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000', reserveBatch: { ...batch('1', '1'), maxAmount: 'x' } })))
      .rejects.toMatchObject({ code: 'invalid-spending-auth-header' });
  });

  const negotiate = (): Promise<{ action: string }> => startNegotiator().handle402(
    {
      requestId: 'r', statusCode: 402, headers: {},
      body: new TextEncoder().encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' })),
    } as never,
    peer,
    conn,
    { requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array() },
  );

  it('opens a new channel with what the cap has left', async () => {
    await open(SELLER_A);
    expect((await negotiate()).action).toBe('retry');
    expect(manager.getActiveSession(SELLER_B)?.reserveMaxAmount).toBe('200000');
  });

  it('opens it also when the deposits hold no more than that', async () => {
    await open(SELLER_A);
    deposits = async () => ({ available: 200_000n, reserved: 300_000n });
    expect((await negotiate()).action).toBe('retry');
    expect(manager.getActiveSession(SELLER_B)?.reserveMaxAmount).toBe('200000');
  });

  describe('gives the budget back when what was signed is never sent', () => {
    const failStore = (): void => { vi.spyOn(store, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); }); };

    it('for a reserve signed elsewhere that cannot be stored', async () => {
      failStore();
      await expect(startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '500000' }))).rejects.toThrow('disk full');
      expect(await manager.reserveBudgetLeft()).toBe(CAP);
    });

    it('for a new channel that cannot be stored', async () => {
      failStore();
      await expect(open(SELLER_A)).rejects.toThrow('disk full');
      expect(await manager.reserveBudgetLeft()).toBe(CAP);
    });

    it('for a top-up that cannot be stored', async () => {
      startBuyer({ maxTotalBudgetUsdc: 3n * STEP });
      await open(SELLER_A);
      failStore();
      await expect(manager.topUpReserve(SELLER_A, mux)).rejects.toThrow('disk full');
      expect(await manager.reserveBudgetLeft()).toBe(2n * STEP);
    });

    // The top-up reads the balance once to size itself and once for the budget.
    it.each([1, 2])('for a top-up whose channel is retired during balance read %i', async (retireAt) => {
      startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
      const channelId = await open(SELLER_A);
      chain.set(channelId, { status: OPEN });
      let reads = 0;
      deposits = async () => {
        if (++reads === retireAt) manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
        return { available: 100_000_000n, reserved: 0n };
      };
      const before = sent.length;
      await manager.topUpReserve(SELLER_A, mux);
      expect(sent).toHaveLength(before);
      expect(await manager.reserveBudgetLeft()).toBe(STEP);
    });

    it('for a spend whose channel is retired while it is signed', async () => {
      startBuyer({ maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: 400_000n });
      const [a, b] = [await open(SELLER_A, 400_000n), await open(SELLER_B, 400_000n)];
      startBuyer();
      chain.set(a, { status: OPEN });
      const sign = wallet.signTypedData.bind(wallet);
      vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
        manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
        return sign(...args);
      });
      const before = sent.length;
      await prompt(SELLER_A, a, 350_000n).catch(() => {});
      expect(sent).toHaveLength(before);
      await prompt(SELLER_B, b, 400_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(400_000n);
    });

    it('and remembers what a closed channel cost', async () => {
      const a = await open(SELLER_A);
      await prompt(SELLER_A, a, 300_000n);
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED);
      chain.set(a, { status: CLOSED, settled: 50_000n });
      const b = await open(SELLER_B, 350_000n);
      giveBack(await manager.claimReserveBudget(a, 100_000n));
      // With no read that could find it again:
      chain.delete(a);
      await prompt(SELLER_B, b, 350_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(350_000n);
    });
  });

  it('counts a channel signed for again while a read of its old state is under way', async () => {
    const old = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(old, NO_CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60_000 });

    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reading = (): void => {};
    const started = new Promise<void>((resolve) => { reading = resolve; });
    let reads = 0;
    beforeRead = () => {
      if (++reads > 1) return;
      reading();
      return held;
    };
    const parallel = manager.authorizeSpending(SELLER_B, mux, 10_000n, CAP);
    await started;
    await startNegotiator().applyExternalSpendingAuth({ peerId: SELLER_A, lastSeen: 0, providers: ['openai'] } as never, conn, signedElsewhere({ channelId: old, reserveMaxAmount: '300000', cumulativeAmount: '300000' }));
    release();
    await expect(parallel).rejects.toMatchObject({ code: 'buyer-budget-too-low' });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  it('keeps counting a retired channel claimed again while its new row is still being persisted', async () => {
    const old = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(old, NO_CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60_000 });

    await manager.claimReserveBudget(old, STEP);
    await expectRefused(() => open(SELLER_B, CAP));
    store.upsertChannel({ ...store.getChannel(old)!, status: CHANNEL_STATUS.ACTIVE, deadline: Math.floor(Date.now() / 1000) + 900 });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  it('keeps counting an external channel\'s reserve after a follow-up spending header and restart', async () => {
    startBuyer({ maxTotalBudgetUsdc: 1_000_000n, maxReserveAmountUsdc: STEP });
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '900000', cumulativeAmount: '0' }));
    startBuyer({ maxTotalBudgetUsdc: 1_000_000n, maxReserveAmountUsdc: STEP });
    const spendingOnly = btoa(JSON.stringify({
      channelId: EXTERNAL, cumulativeAmount: '50000', metadataHash: `0x${'00'.repeat(32)}`, metadata: '0x', spendingAuthSig: `0x${'33'.repeat(65)}`,
    }));
    await startNegotiator().applyExternalSpendingAuth(peer, conn, spendingOnly);
    expect(await manager.reserveBudgetLeft()).toBe(100_000n);
    await expectRefused(() => open(SELLER_A, STEP));
  });

  it('keeps counting it while an asynchronous store writes the new row', async () => {
    const old = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(old, NO_CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60_000 });

    const [writing, written] = [gate(), gate()];
    const commit = store.commitAuthorization.bind(store);
    vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
      writing.open();
      await written.opened;
      commit(...args);
    }) as never);
    const external = startNegotiator().applyExternalSpendingAuth(
      { peerId: SELLER_A, lastSeen: 0, providers: ['openai'] } as never, conn,
      signedElsewhere({ channelId: old, reserveMaxAmount: '300000', cumulativeAmount: '300000' }),
    );
    await writing.opened;
    await expectRefused(() => open(SELLER_B, CAP));
    written.open();
    await external;
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  describe('a later header signed elsewhere for a stored channel', () => {
    const SIG = (byte: string): string => `0x${byte.repeat(65)}`;
    const SALT = `0x${'44'.repeat(32)}`;
    const send = (fields: object): Promise<void> => startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere(fields));

    it('does not lower the stored reserve, spend or deadline', async () => {
      const deadline = Math.floor(Date.now() / 1000) + 5_000;
      await send({ reserveMaxAmount: '500000', reserveDeadline: deadline });
      const opening = store.getChannel(EXTERNAL)!.latestReserveAuthSig;
      await send({ reserveSalt: undefined, reserveDeadline: undefined, cumulativeAmount: '50000', spendingAuthSig: SIG('88'), metadata: '0x01' });
      startBuyer();
      await send({ reserveMaxAmount: '1', cumulativeAmount: '0', reserveDeadline: deadline - 1_000, spendingAuthSig: SIG('99') });

      expect(store.getChannel(EXTERNAL)).toMatchObject({
        reserveMaxAmount: '500000', reserveSalt: SALT, latestReserveAuthSig: opening, latestReserveDeadline: deadline, reserveAuthPending: true,
        authMax: '50000', latestSpendingAuthSig: SIG('88'), latestMetadata: '0x01',
      });
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(0n);
    });

    it('keeps the deposit already confirmed when it raises the reserve', async () => {
      await send({ reserveMaxAmount: '200000' });
      await manager.handleAuthAck(SELLER_B, { channelId: EXTERNAL });
      await send({ reserveMaxAmount: '400000', spendingAuthSig: SIG('99') });
      expect(store.getChannel(EXTERNAL)).toMatchObject({
        reserveMaxAmount: '400000', confirmedReserveAmount: '200000', reserveAuthPending: true, latestReserveAuthSig: SIG('99'),
      });
    });

    it('counts its reserve also without a salt, and still waits for the seller to confirm it', async () => {
      startBuyer({ maxTotalBudgetUsdc: 600_000n, maxReserveAmountUsdc: 100_000n });
      const negotiator = startNegotiator();
      vi.mocked(manager.isLockConfirmed).mockRestore();
      let done = false;
      const applied = negotiator.applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveSalt: undefined, reserveMaxAmount: '500000' }))
        .then(() => { done = true; });
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      expect(done).toBe(false);
      await manager.handleAuthAck(SELLER_B, { channelId: EXTERNAL });
      await applied;
      startBuyer({ maxTotalBudgetUsdc: 600_000n, maxReserveAmountUsdc: 100_000n });
      expect(await manager.reserveBudgetLeft()).toBe(100_000n);
    });
  });

  it('keeps a stored deposit whose reserve amount is not known', async () => {
    const a = await open(SELLER_B);
    store.upsertChannel({ ...store.getChannel(a)!, reserveMaxAmount: undefined, confirmedReserveAmount: '400000' });
    startBuyer();
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ channelId: a, reserveSalt: undefined, cumulativeAmount: '1' }));
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(100_000n);
  });

  it('counts a reserve raised without a salt, but does not take it as confirmed', async () => {
    const a = await manager.authorizeSpending(SELLER_B, mux, 10_000n, 100_000n);
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ channelId: a, reserveSalt: undefined, reserveMaxAmount: '400000', cumulativeAmount: '1' }));
    startBuyer();
    expect(manager.isLockConfirmed(SELLER_B)).toBe(false);
    expect(manager.getReserveCeiling(SELLER_B)).toBeLessThanOrEqual(100_000n);
    expect(await manager.reserveBudgetLeft()).toBe(100_000n);

    // The seller never reserved it, and no longer can.
    manager.retireSession(SELLER_B, CHANNEL_STATUS.GHOST);
    chain.set(a, NO_CHANNEL);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 60 * 60_000 });
    expect(await manager.reserveBudgetLeft()).toBe(CAP);
  });

  it('does not count a channel of unknown reserve with less after a later header without a salt', async () => {
    const send = (fields: object): Promise<void> => startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveSalt: undefined, ...fields }));
    await send({ cumulativeAmount: '1' });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
    await send({ cumulativeAmount: '1', reserveMaxAmount: '1' });
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  it('does not count a channel of unknown reserve with less after a later salted or batched header', async () => {
    const send = (fields: object): Promise<void> => startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere(fields));
    await send({ reserveSalt: undefined, cumulativeAmount: '1' });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
    await send({ reserveSalt: undefined, cumulativeAmount: '1', reserveBatch: batch('1', '1') });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
    await send({ cumulativeAmount: '1', reserveMaxAmount: '0' });
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  it('counts a channel stored before its reserve was with a whole step, also after a later salted header', async () => {
    const a = await open(SELLER_B);
    store.upsertChannel({ ...store.getChannel(a)!, reserveMaxAmount: undefined, confirmedReserveAmount: undefined, highestReserveAmount: undefined, reserveAuthPending: undefined });
    startBuyer();
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ channelId: a, reserveMaxAmount: '1' }));
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  it('gives back overlapping claims in any order', async () => {
    const a = await open(SELLER_A);
    await prompt(SELLER_A, a, 300_000n);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED);
    chain.set(a, { status: CLOSED, settled: 50_000n });
    const b = await open(SELLER_B, 350_000n);
    const first = await manager.claimReserveBudget(a, 100_000n);
    chain.delete(a);
    const second = await manager.claimReserveBudget(a, 100_000n);
    giveBack(first);
    giveBack(second);
    await prompt(SELLER_B, b, 350_000n);
    expect(manager.getCumulativeAmount(SELLER_B)).toBe(350_000n);
  });

  it('gives back a top-up and a replay of the opening that overlap, when their channel is retired', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    const a = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    chain.set(a, { status: OPEN });
    // So close to its deadline that the replay is signed anew.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 880_000 });
    const signing = [gate(), gate()];
    const release = [gate(), gate()];
    const sign = wallet.signTypedData.bind(wallet);
    let signed = 0;
    vi.spyOn(wallet, 'signTypedData').mockImplementation(async (...args) => {
      const turn = signed++;
      signing[turn]?.open();
      await release[turn]?.opened;
      return sign(...args);
    });
    const before = sent.length;
    const topUp = manager.topUpReserve(SELLER_A, mux);
    await signing[0]!.opened;
    const replay = manager.resendPendingReserveAuth(SELLER_A, mux);
    await signing[1]!.opened;
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    release[0]!.open();
    await topUp;
    release[1]!.open();
    await expect(replay).rejects.toMatchObject({ code: 'buyer-session-state' });
    vi.mocked(wallet.signTypedData).mockRestore();
    expect(sent).toHaveLength(before);
    expect(await manager.reserveBudgetLeft()).toBe(STEP);
  });

  it.each([
    ['negative', { cumulativeAmount: '-500000', reserveMaxAmount: '-500000' }],
    ['empty', { cumulativeAmount: '', reserveMaxAmount: '' }],
    ['boolean', { cumulativeAmount: false, reserveMaxAmount: false }],
    ['a number', { cumulativeAmount: 0, reserveMaxAmount: '1' }],
    ['hexadecimal', { reserveMaxAmount: '0x10' }],
    ['null', { reserveMaxAmount: null }],
    ['negative in the batch', { reserveMaxAmount: '1', reserveBatch: batch('-500000', '-500000') }],
    ['missing in the batch', { reserveMaxAmount: '1', reserveBatch: {} }],
    ['in a batch that is a list', { reserveMaxAmount: '1', reserveBatch: [batch('1', '1')] }],
    ['in a batch that is null', { reserveMaxAmount: '1', reserveBatch: null }],
    ['fine, but whose signature is no string', { reserveMaxAmount: '1', spendingAuthSig: false }],
    ['fine, but whose metadata is no string', { reserveMaxAmount: '1', metadata: false }],
    ['fine, but whose salt is no string', { reserveMaxAmount: '1', reserveSalt: 5 }],
    ['with a deadline that is no time', { reserveMaxAmount: '1', reserveBatch: { ...batch('1', '1'), deadline: 'soon' } }],
  ])('refuses a header signed elsewhere whose amounts are %s', async (_what, fields) => {
    await expect(startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere(fields))).rejects.toMatchObject({ code: 'invalid-spending-auth-header' });
    expect(store.getChannel(EXTERNAL)).toBeNull();
  });

  it.each([
    { left: 'nothing', reserved: 500_000n },
    { left: 'less than one request', reserved: 495_000n },
  ])('says the budget is used up, not the deposits, when it has $left', async ({ reserved }) => {
    startBuyer({ maxReserveAmountUsdc: 1_000_000n });
    await open(SELLER_A, reserved);
    deposits = async () => ({ available: 500_000n, reserved });
    await expectRefused(() => negotiate());
  });

  it('says so also when the deposits are used up with it', async () => {
    startBuyer({ maxReserveAmountUsdc: 1_000_000n });
    await open(SELLER_A, CAP);
    deposits = async () => ({ available: 0n, reserved: CAP });
    await expectRefused(() => negotiate());
  });

  it('lets a second 402 of the same new seller join the opening that takes what the cap has left', async () => {
    const earlier = await open(SELLER_A);
    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(earlier, { status: OPEN });
    const negotiator = startNegotiator();
    // The negotiator installs its own reader: 20 ms per read, like an RPC.
    manager.setChannelReader(chainReader(async (channelId) => {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return { buyer: wallet.address, seller: peer, deposit: STEP, settled: 0n, ...chain.get(channelId) } as unknown as ChannelInfo;
    }));
    const paymentRequired = () => negotiator.handle402(
      {
        requestId: 'r', statusCode: 402, headers: {},
        body: new TextEncoder().encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' })),
      } as never,
      peer,
      conn,
      { requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array() },
    );
    const first = paymentRequired();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    const second = paymentRequired();
    await expect(Promise.all([first, second])).resolves.toMatchObject([{ action: 'retry' }, { action: 'retry' }]);
  });

  it('keeps counting a top-up the seller holds after the opening is replayed and the buyer restarts', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await open(SELLER_A);
    // The seller acknowledged but never called reserve(): the chain holds no deposit.
    manager.setChannelDepositReader(async () => 0n);
    await manager.topUpReserve(SELLER_A, mux);
    await manager.resendReserveAuth(SELLER_A, mux);
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await expectRefused(() => open(SELLER_B));
  });

  it('keeps counting a reserve signed elsewhere after the pending opening is replayed and the buyer restarts', async () => {
    const a = await manager.authorizeSpending(SELLER_B, mux, 10_000n, 100_000n);
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ channelId: a, reserveSalt: undefined, reserveMaxAmount: '400000' }));
    await manager.resendPendingReserveAuth(SELLER_B, mux);
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(100_000n);
  });

  it('keeps counting a top-up when an older copy of the channel is stored over it', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    const a = await open(SELLER_A);
    const sign = wallet.signTypedData.bind(wallet);
    // The top-up is stored while a spend of the same channel is being signed.
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      await manager.topUpReserve(SELLER_A, mux);
      return sign(...args);
    });
    await prompt(SELLER_A, a, 100_000n);
    expect(sent.map((auth) => auth.reserveMaxAmount ?? null)).toEqual(['300000', '600000', null]);
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await expectRefused(() => open(SELLER_B));
  });

  it('keeps counting an unexpired replayed reserve when an older copy of the channel is stored over it', async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    const a = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    const firstDeadline = store.getChannel(a)!.deadline;

    // The pending opening is re-signed with a fresh deadline while a spend of the same channel is being signed.
    vi.setSystemTime(t0 + 4_000_000);
    const sign = wallet.signTypedData.bind(wallet);
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      await manager.resendPendingReserveAuth(SELLER_A, mux);
      return sign(...args);
    });
    await prompt(SELLER_A, a, STEP);
    const replayedDeadline = sent.filter((auth) => auth.channelId === a && auth.reserveDeadline).at(-1)!.reserveDeadline!;

    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(a, NO_CHANNEL);
    const checkSec = firstDeadline + 3601;
    expect(checkSec).toBeLessThan(replayedDeadline);
    vi.setSystemTime(checkSec * 1000);
    startBuyer();
    await expectRefused(() => open(SELLER_B, CAP));
  });

  it('keeps counting an unexpired top-up when an older copy of the channel is stored over it', async () => {
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    const a = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    const firstDeadline = store.getChannel(a)!.deadline;
    vi.setSystemTime(t0 + 4_000_000);
    const sign = wallet.signTypedData.bind(wallet);
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      await manager.topUpReserve(SELLER_A, mux);
      return sign(...args);
    });
    await prompt(SELLER_A, a, 100_000n);
    // The spend is stored, and the top-up with its signature is still the reserve to replay.
    expect(store.getChannel(a)).toMatchObject({ authMax: '100000', reserveMaxAmount: '600000', latestReserveDeadline: sent.find((auth) => auth.reserveMaxAmount === '600000')!.reserveDeadline });

    manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
    chain.set(a, NO_CHANNEL);
    vi.setSystemTime((firstDeadline + 3601) * 1000);
    startBuyer({ maxTotalBudgetUsdc: 2n * STEP });
    await expectRefused(() => open(SELLER_B));
  });

  it('keeps a reserve confirmed while a spend of the same channel is signed', async () => {
    const a = await manager.authorizeSpending(SELLER_A, mux, 10_000n, STEP);
    const sign = wallet.signTypedData.bind(wallet);
    vi.spyOn(wallet, 'signTypedData').mockImplementationOnce(async (...args) => {
      await manager.handleAuthAck(SELLER_A, { channelId: a });
      return sign(...args);
    });
    await prompt(SELLER_A, a, 100_000n);
    expect(store.getChannel(a)).toMatchObject({ authMax: '100000', reserveAuthPending: false, confirmedReserveAmount: '300000' });
  });

  it('keeps counting a reserve signed elsewhere until its own deadline, also after a replay with an earlier one', async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    const a = await manager.authorizeSpending(SELLER_B, mux, 10_000n, 100_000n);
    const late = Math.floor(t0 / 1000) + 10_000;
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ channelId: a, reserveMaxAmount: '400000', reserveBatch: batch('400000', '0', { channelId: a, deadline: late }) }));
    await manager.resendReserveAuth(SELLER_B, mux);
    manager.retireSession(SELLER_B, CHANNEL_STATUS.GHOST);
    chain.set(a, NO_CHANNEL);
    vi.setSystemTime((late - 1) * 1000);
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(100_000n);
  });

  it('keeps a reserve signed elsewhere while a top-up is stored whose channel is then retired', async () => {
    startBuyer({ maxTotalBudgetUsdc: 1_000_000n });
    const a = await open(SELLER_B);
    chain.set(a, { status: OPEN });
    const commit = store.commitAuthorization.bind(store);
    vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
      commit(...args);
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ channelId: a, reserveSalt: undefined, reserveMaxAmount: '900000' }));
      manager.retireSession(SELLER_B, CHANNEL_STATUS.GHOST);
    }) as never);
    await manager.topUpReserve(SELLER_B, mux);
    startBuyer({ maxTotalBudgetUsdc: 1_000_000n });
    expect(await manager.reserveBudgetLeft()).toBe(100_000n);
  });

  describe('a header signed elsewhere that names no reserve', () => {
    const send = (fields: object): Promise<void> => startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere(fields));

    it.each(['0', '50000'])('is refused for a new channel when no reserve step is left (spend %s)', async (cumulativeAmount) => {
      await open(SELLER_A, CAP - STEP + 1n);
      await expect(send({ reserveSalt: undefined, cumulativeAmount })).rejects.toMatchObject({ code: 'buyer-budget-too-low' });
      expect(store.getChannel(EXTERNAL)).toBeNull();
    });

    it('counts with what it spends when it opens the channel, as the seller reserves it', async () => {
      await send({ cumulativeAmount: '50000' });
      expect(store.getChannel(EXTERNAL)?.reserveMaxAmount).toBe('50000');
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 50_000n);
    });

    it('refuses a zero-reserve salted header when no reserve step is left and counts an uncapped one as unknown', async () => {
      await open(SELLER_A, CAP);
      await expect(send({ cumulativeAmount: '0', reserveMaxAmount: '0' })).rejects.toMatchObject({ code: 'buyer-budget-too-low' });
      expect(store.getChannel(EXTERNAL)).toBeNull();
      await expect(send({ reserveSalt: undefined, cumulativeAmount: '0' })).rejects.toMatchObject({ code: 'buyer-budget-too-low' });

      startBuyer({ maxTotalBudgetUsdc: undefined });
      await send({ channelId: `0x${'12'.repeat(32)}`, cumulativeAmount: '0' });
      startBuyer();
      expect(await manager.reserveBudgetLeft(manager.getActiveSession(SELLER_A)!.sessionId)).toBe(CAP - STEP);
    });

    it.each([
      ['whose salt is not the one of the channel', { reserveSalt: `0x${'45'.repeat(32)}` }],
      ['whose salt is no salt', { reserveSalt: 'x' }],
      ['whose reserve is not signed by this wallet', { spendingAuthSig: `0x${'00'.repeat(65)}` }],
      ['without a deadline to check its signature with', { reserveDeadline: undefined }],
    ])('counts a whole reserve step for a new channel from a header %s, also after a spending header', async (_what, fields) => {
      await send({ reserveMaxAmount: '1', ...fields });
      expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
      await send({ reserveSalt: undefined, cumulativeAmount: '1' });
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
    });

    it.each([
      ['no reserve', {}],
      ['a zero reserve', { reserveMaxAmount: '0' }],
      ['a reserve this wallet did not sign', { reserveMaxAmount: '1', spendingAuthSig: `0x${'00'.repeat(65)}` }],
    ])('counts a whole reserve step for a channel stored before the cap was set from a header with %s', async (_what, fields) => {
      startBuyer({ maxTotalBudgetUsdc: undefined });
      await send(fields);
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
    });

    it('counts what is already deposited for the channel', async () => {
      chain.set(EXTERNAL, { status: OPEN, deposit: 400_000n });
      await send({ reserveMaxAmount: '1' });
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 400_000n);
    });

    it.each([
      ['the read fails', { getSession: async () => { throw new Error('RPC unavailable'); } }],
      ['there is no client to read it with', null],
    ])('is refused for a new channel, with nothing stored, when %s', async (_what, channels) => {
      const readFailed = vi.fn();
      const negotiator = startNegotiator(channels, readFailed);
      const apply = (fields: object): Promise<void> => negotiator.applyExternalSpendingAuth(peer, conn, signedElsewhere(fields));
      chain.set(EXTERNAL, { status: OPEN, deposit: 600_000n });
      await expectRefused(() => apply({ reserveSalt: undefined, cumulativeAmount: '0' }), 'chain-rpc-unavailable');
      // Its own opening would fit: the chain is the reason, not the budget.
      await open(SELLER_A, STEP);
      await expectRefused(() => apply({ reserveMaxAmount: '100000' }), 'chain-rpc-unavailable');
      expect(store.getChannel(EXTERNAL)).toBeNull();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
      expect(readFailed).toHaveBeenCalledTimes(2);
    });

    it('is applied without a chain read to a channel whose reserve is known', async () => {
      await send({ reserveMaxAmount: '100000' });
      await startNegotiator(null).applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveSalt: undefined, cumulativeAmount: '50000' }));
      expect(store.getChannel(EXTERNAL)?.authMax).toBe('50000');
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 100_000n);
    });

    it('counts a salted spending header for a channel already open on-chain with at least one reserve step', () => withRealSeller(async (real) => {
      expect(await real.seller.handleSpendingAuth(identity.peerId, {
        channelId: real.channelId, cumulativeAmount: '0', metadataHash: ZERO_METADATA_HASH, metadata: encodeMetadata(ZERO_METADATA),
        spendingAuthSig: await real.signReserve(STEP), reserveSalt: real.salt, reserveMaxAmount: STEP.toString(), reserveDeadline: real.deadline,
      }, real.sellerMux)).toBe('reserved');
      real.seller.onBuyerDisconnect(identity.peerId);

      await real.apply({ spendingAuthSig: await real.signSpend(0n), reserveSalt: real.salt, reserveMaxAmount: '1' });

      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBeLessThanOrEqual(CAP - STEP);
      await expectRefused(() => open(SELLER_A, CAP - 1n));
    }));
  });

  it.each([
    { cap: undefined, restart: false },
    { cap: undefined, restart: true },
    { cap: CAP, restart: false },
    { cap: CAP, restart: true },
  ])('does not sign the reserve of an opening as spent after a signed spend (cap $cap, restart $restart)', ({ cap, restart }) => withRealSeller(async (real) => {
    startBuyer({ maxTotalBudgetUsdc: cap });
    // The opening names no reserveMaxAmount: its cumulativeAmount is what the seller reserves.
    await real.apply({ cumulativeAmount: '400000', reserveSalt: real.salt, reserveDeadline: real.deadline, spendingAuthSig: await real.signReserve(400_000n) });
    const spendingAuthSig = await real.signSpend(50_000n);
    await real.apply({ cumulativeAmount: '50000', spendingAuthSig });
    expect(await Promise.all(real.answers)).toEqual(['reserved', 'accepted']);
    expect(store.getChannel(real.channelId)).toMatchObject({ authMax: '50000', latestSpendingAuthSig: spendingAuthSig });

    if (restart) startBuyer({ maxTotalBudgetUsdc: cap });
    await manager.handleNeedAuth(real.sellerPeerId, {
      channelId: real.channelId, requiredCumulativeAmount: '60000', currentAcceptedCumulative: '50000', deposit: '400000',
    }, real.buyerMux);
    const signed = sent.filter((auth) => !auth.reserveSalt && !auth.reserveMaxAmount).map((auth) => BigInt(auth.cumulativeAmount));
    expect(signed.reduce((most, amount) => (amount > most ? amount : most))).toBe(60_000n);
    expect(await Promise.all(real.answers)).not.toContain('rejected');

    // The whole reserve still counts, also under a cap set only now.
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(CAP - 400_000n);
  }));

  describe.each([
    { cap: undefined, restart: false },
    { cap: undefined, restart: true },
    { cap: CAP, restart: false },
    { cap: CAP, restart: true },
  ])('an opening that names its reserve as its cumulativeAmount (cap $cap, restart $restart)', ({ cap, restart }) => {
    it.each([
      { then: 'nothing', headers: [], answers: [] },
      { then: 'a spend with the salt', headers: ['salted spend'], answers: ['accepted'] },
      { then: 'a spend with the salt and the reserve', headers: ['salted spend with reserve'], answers: ['accepted'] },
      { then: 'its reserve named again without a spend', headers: ['reserve'], answers: ['rejected'] },
      { then: 'a second opening', headers: ['second opening'], answers: ['rejected'] },
      { then: 'a signed spend and the opening again', headers: ['spend', 'opening'], answers: ['accepted', 'rejected'] },
    ] as const)('is not signed as spent after $then', ({ headers, answers }) => withRealSeller(async (real) => {
      const reserve = { reserveSalt: real.salt, reserveDeadline: real.deadline };
      const opening = { ...reserve, cumulativeAmount: '400000', spendingAuthSig: await real.signReserve(400_000n) };
      const spend = { cumulativeAmount: '50000', spendingAuthSig: await real.signSpend(50_000n) };
      const fields = {
        opening,
        spend,
        'salted spend': { ...spend, ...reserve },
        'salted spend with reserve': { ...spend, ...reserve, reserveMaxAmount: '400000' },
        reserve: { ...opening, cumulativeAmount: '0', reserveMaxAmount: '400000' },
        'second opening': { ...reserve, cumulativeAmount: '100000', spendingAuthSig: await real.signReserve(100_000n) },
      };
      startBuyer({ maxTotalBudgetUsdc: cap });
      await real.apply(opening);
      // The buyer also learns of a header the seller rejects.
      for (const name of headers) await real.apply(fields[name]).catch(() => {});
      expect(await Promise.all(real.answers)).toEqual(['reserved', ...answers]);

      if (restart) startBuyer({ maxTotalBudgetUsdc: cap });
      const before = sent.length;
      await manager.handleNeedAuth(real.sellerPeerId, {
        channelId: real.channelId, requiredCumulativeAmount: '60000', currentAcceptedCumulative: '0', deposit: '400000',
      }, real.buyerMux);
      for (const auth of sent.slice(before)) expect(BigInt(auth.cumulativeAmount)).toBeLessThanOrEqual(60_000n);
      const answered = await Promise.all(real.answers);
      const signed = sent.slice(before).map((auth, i) => [auth.cumulativeAmount, auth.reserveMaxAmount, answered[before + i]]);
      // With a cap, and for the opening alone, the seller is paid, with no top-up yet.
      if (cap !== undefined || headers.length === 0) expect(signed).toEqual([['60000', undefined, 'accepted']]);

      // The whole reserve still counts, also under a cap set only now.
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 400_000n);
    }));
  });

  it('tops up from the reserve an opening names as its cumulativeAmount once that is nearly spent', () => withRealSeller(async (real) => {
    startBuyer({ maxTotalBudgetUsdc: undefined });
    await real.apply({ cumulativeAmount: '400000', reserveSalt: real.salt, reserveDeadline: real.deadline, spendingAuthSig: await real.signReserve(400_000n) });
    await manager.handleNeedAuth(real.sellerPeerId, {
      channelId: real.channelId, requiredCumulativeAmount: '390000', currentAcceptedCumulative: '0', deposit: '400000',
    }, real.buyerMux);
    expect(sent.slice(1).map((auth) => [auth.cumulativeAmount, auth.reserveMaxAmount])).toEqual([['390000', undefined], ['390000', '700000']]);
    expect(await Promise.all(real.answers)).toEqual(['reserved', 'accepted', 'accepted']);
  }));

  describe.each([undefined, CAP])('a batch whose spend this wallet did not sign, in a header it did (cap %s)', (cap) => {
    const other = Wallet.createRandom();
    const forged: Array<[string, () => object]> = [
      ['has no valid signature', () => ({ spendingAuthSig: `0x${'55'.repeat(65)}` })],
      ['is signed by another wallet', () => ({ spendingAuthSig: signSpend(EXTERNAL, '400000', other as unknown as typeof wallet) })],
      ['is signed for another channel', () => ({ spendingAuthSig: signSpend(`0x${'12'.repeat(32)}`, '400000') })],
      ['is signed for another amount', () => ({ spendingAuthSig: signSpend(EXTERNAL, '10000') })],
      ['has metadata that is not what was signed', () => ({ metadata: '0x01' })],
      ['has a metadata hash that was not signed', () => ({ metadata: '0x01', metadataHash: keccak256('0x01') })],
    ];

    it.each(forged)('is never stored or signed as spent when it %s', async (_what, fields) => {
      startBuyer({ maxTotalBudgetUsdc: cap });
      const send = (header: object): Promise<void> => startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere(header));
      await send({ reserveMaxAmount: '400000' });
      await manager.handleAuthAck(SELLER_B, { channelId: EXTERNAL });
      const spend = { ...NO_METADATA, cumulativeAmount: '10000', spendingAuthSig: signSpend(EXTERNAL, '10000') };
      await send({ ...spend, reserveSalt: undefined, reserveBatch: { ...batch('400000', '400000'), ...fields() } });

      for (const restart of [false, true]) {
        if (restart) startBuyer({ maxTotalBudgetUsdc: cap });
        expect(store.getChannel(EXTERNAL)).toMatchObject({ authMax: '10000' });
        expect(manager.getCumulativeAmount(SELLER_B)).toBe(10_000n);
        expect(await manager.buildCloseChannelRequest(SELLER_B)).toMatchObject({ channelId: EXTERNAL, cumulativeAmount: '10000' });
      }
      await prompt(SELLER_B, EXTERNAL, 20_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBeLessThanOrEqual(20_000n);
    });

    it.each(forged)('is not sent as spent with a replay of its opening when it %s', async (_what, fields) => {
      startBuyer({ maxTotalBudgetUsdc: cap });
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000', reserveBatch: { ...batch('400000', '400000'), ...fields() } }));
      await manager.resendReserveAuth(SELLER_B, mux);
      expect(sent.at(-1)).toMatchObject({ channelId: EXTERNAL, cumulativeAmount: '0', reserveMaxAmount: '100000' });
    });

    it('is not replayed with a reserve this wallet did not sign either', async () => {
      startBuyer({ maxTotalBudgetUsdc: cap });
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000', reserveBatch: { ...batch('400000', '0'), reserveAuthSig: `0x${'66'.repeat(65)}` } }));
      await manager.resendPendingReserveAuth(SELLER_B, mux);
      expect(sent.at(-1)).toMatchObject({ channelId: EXTERNAL, reserveMaxAmount: '100000' });
    });
  });

  describe('when the same store is used on another deployment', () => {
    const OTHER = { channelsContractAddress: `0x${'c2'.repeat(20)}` };
    /** A channel confirmed on the first deployment. The next one's chain does not know it. */
    const earlier = async (): Promise<string> => {
      const channelId = await open(SELLER_A, 400_000n);
      manager.retireSession(SELLER_A, CHANNEL_STATUS.GHOST);
      chain.set(channelId, NO_CHANNEL);
      return channelId;
    };

    it.each([
      ['another Channels contract', OTHER],
      ['another chain', { chainId: 8453 }],
    ])('does not count a channel confirmed on the earlier one (%s)', async (_what, deployment) => {
      await earlier();
      startBuyer(deployment);
      expect(await manager.reserveBudgetLeft()).toBe(CAP);
      await open(SELLER_B, STEP);
      startBuyer(deployment);
      expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
      // Back on the first one, only its own channel counts.
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 400_000n);
    });

    it('takes the contract address in any case as the same deployment', async () => {
      await earlier();
      startBuyer({ channelsContractAddress: `0x${'CC'.repeat(20)}` });
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 400_000n);
    });

    it('counts a channel from a header signed elsewhere on its own deployment only', async () => {
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000' }));
      startBuyer(OTHER);
      expect(await manager.reserveBudgetLeft()).toBe(CAP);
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 100_000n);
    });

    it.each([OTHER, { chainId: 8453 }])('still counts a channel on the first one after a payment was recovered on the other (%o)', async (deployment) => {
      await open(SELLER_B, 400_000n);
      startBuyer(deployment);
      expect((await negotiate()).action).toBe('retry');
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 400_000n);
      await expectRefused(() => open(SELLER_A, 100_001n));
    });

    it.each([
      { cap: CAP, deployment: OTHER },
      { cap: CAP, deployment: { chainId: 8453 } },
      { cap: undefined, deployment: OTHER },
    ])('recovers a payment there on a new channel and keeps the earlier one as it was (cap $cap, $deployment)', async ({ cap, deployment }) => {
      startBuyer({ maxTotalBudgetUsdc: cap });
      const first = await open(SELLER_B, 200_000n);
      await prompt(SELLER_B, first, 50_000n);
      const before = store.getChannel(first);

      startBuyer({ ...deployment, maxTotalBudgetUsdc: cap });
      expect(manager.getActiveSession(SELLER_B)).toBeNull();
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(0n);
      expect((await negotiate()).action).toBe('retry');
      const second = manager.getActiveSession(SELLER_B)!.sessionId;
      expect(second).not.toBe(first);
      expect(store.getChannel(first)).toEqual(before);

      // Back on the first one its channel counts, and is the one paid on, though it is the older one.
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 200_000n);
      expect(manager.getActiveSession(SELLER_B)?.sessionId).toBe(first);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(50_000n);
      startBuyer(deployment);
      expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
      expect(manager.getActiveSession(SELLER_B)?.sessionId).toBe(second);
    });

    it.each([undefined, CAP])('refuses a header for a channel stored on the earlier one (cap %s)', async (cap) => {
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000' }));
      const before = store.getChannel(EXTERNAL);
      startBuyer({ ...OTHER, maxTotalBudgetUsdc: cap });
      await expectRefused(() => startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '1' })), 'invalid-spending-auth-header');
      expect(store.getChannel(EXTERNAL)).toEqual(before);
    });

    it('leaves the earlier channels alone when the stored ones are checked against its chain', async () => {
      const first = await open(SELLER_B, 100_000n);
      startBuyer(OTHER);
      const second = await open(SELLER_B, 100_000n);
      chain.set(second, { buyer: wallet.address, status: CLOSED, settled: 0n });
      const channels = { getSession: async (id: string) => ({ ...NO_CHANNEL, ...chain.get(id) }) as ChannelInfo };
      const result = await reconcileStoredChannels({ store, channels, buyerEvmAddr: wallet.address, deployment: manager.deployment });
      expect(result).toMatchObject({ retired: [{ channelId: second }], unchecked: 0 });
      expect(store.getChannel(first)?.status).toBe(CHANNEL_STATUS.ACTIVE);
    });

    it.each(['lower case', 'another case'])('sends nothing for a channel that a buyer on the other one stored meanwhile (its id in %s)', async (spelling) => {
      const paused = gate();
      const reading = gate();
      deposits = async () => { reading.open(); await paused.opened; return { available: 100_000_000n, reserved: 0n }; };
      const ownConn = { send: vi.fn(), sendControlFrame: vi.fn() } as never as typeof conn;
      const attempt = startNegotiator().applyExternalSpendingAuth(peer, ownConn, signedElsewhere({ reserveMaxAmount: '400000' }));
      await reading.opened;

      // Another process: its own handle on the same database.
      const ownStore = store;
      deposits = async () => ({ available: 100_000_000n, reserved: 0n });
      store = new ChannelStore(dir);
      try {
        startBuyer(OTHER);
        await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000' }));
        const theirs = { ...store.getChannel(EXTERNAL)!, sessionId: spelling === 'lower case' ? EXTERNAL : EXTERNAL.replace(/[a-f]/, (letter) => letter.toUpperCase()) };
        removeRow(EXTERNAL);
        store.upsertChannel(theirs);
        paused.open();
        await expect(attempt).rejects.toMatchObject({ code: 'invalid-spending-auth-header' });
        expect(ownConn.send).not.toHaveBeenCalled();
        expect(ownConn.sendControlFrame).not.toHaveBeenCalled();
        expect(store.getBuyerPaymentChannels(wallet.address)).toEqual([theirs]);
      } finally {
        store.close();
        store = ownStore;
      }
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP);
    });

    /** Makes the stored channel one of an older release, which recorded no deployment. */
    const fromOlderRelease = (channelId: string, fields: object = {}): void => {
      store.upsertChannel({ ...store.getChannel(channelId)!, ...fields });
      (store as unknown as { _db: { prepare(sql: string): { run(id: string): void } } })._db
        .prepare("UPDATE payment_channels SET payment_recovery = json_remove(payment_recovery, '$.channelsAddress', '$.channelsChainId') WHERE session_id = ?")
        .run(channelId);
    };

    it.each([OTHER, { chainId: 8453 }])('counts a channel stored before the deployment was recorded there too, but signs nothing for it (%o)', async (deployment) => {
      const first = await open(SELLER_B, 200_000n);
      await prompt(SELLER_B, first, 50_000n);
      fromOlderRelease(first);
      const before = store.getChannel(first);

      startBuyer(deployment);
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 200_000n);
      expect(manager.getActiveSession(SELLER_B)).toBeNull();
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(0n);
      expect((await negotiate()).action).toBe('retry');
      expect(manager.getActiveSession(SELLER_B)!.sessionId).not.toBe(first);
      await expectRefused(() => open(SELLER_A, 1n));
      expect(store.getChannel(first)).toEqual(before);

      // Its own deployment goes on where it was.
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 200_000n);
      expect(await manager.buildCloseChannelRequest(SELLER_B)).toMatchObject({ channelId: first, cumulativeAmount: '50000' });
    });

    it.each([
      ['a reserve not confirmed yet', 0n, {}],
      ['a spend, stored before reserves were', 50_000n, { reserveSalt: undefined, reserveMaxAmount: undefined, latestReserveAuthSig: undefined, latestReserveDeadline: undefined }],
      ['a reserve named only as its spend', 0n, { reserveMaxAmount: null, authMax: '200000' }],
    ])('goes on after an upgrade with a channel whose stored signature shows it is on this one (%s)', async (_what, spend, fields) => {
      const channelId = await manager.authorizeSpending(SELLER_A, mux, 10_000n, 200_000n);
      if (spend > 0n) {
        await manager.handleAuthAck(SELLER_A, { channelId });
        await prompt(SELLER_A, channelId, spend);
      }
      fromOlderRelease(channelId, fields);
      startBuyer();
      expect(manager.getActiveSession(SELLER_A)?.sessionId).toBe(channelId);
      startBuyer(OTHER);
      expect(manager.getActiveSession(SELLER_A)).toBeNull();
    });

    it('opens a new channel instead of one whose stored signatures show no deployment', async () => {
      const channelId = await open(SELLER_B, 200_000n);
      fromOlderRelease(channelId, { latestReserveAuthSig: null, latestSpendingAuthSig: null });
      startBuyer();
      expect(manager.getActiveSession(SELLER_B)).toBeNull();
      expect((await negotiate()).action).toBe('retry');
      expect(manager.getActiveSession(SELLER_B)!.sessionId).not.toBe(channelId);
      expect(await manager.reserveBudgetLeft()).toBe(0n);
    });

    it.each([undefined, CAP])('refuses a header for one stored before it was recorded, unless its signature is for this one (cap %s)', async (cap) => {
      const header = signedElsewhere({ reserveMaxAmount: '100000' });
      await startNegotiator().applyExternalSpendingAuth(peer, conn, header);
      fromOlderRelease(EXTERNAL);
      const before = store.getChannel(EXTERNAL);
      startBuyer({ ...OTHER, maxTotalBudgetUsdc: cap });
      await expectRefused(() => startNegotiator().applyExternalSpendingAuth(peer, conn, header), 'invalid-spending-auth-header');
      expect(store.getChannel(EXTERNAL)).toEqual(before);
      startBuyer({ maxTotalBudgetUsdc: cap });
      await startNegotiator().applyExternalSpendingAuth(peer, conn, header);
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 100_000n);
    });

    it('signs no close when the channel asked for is the one there', async () => {
      const first = await open(SELLER_B, 100_000n);
      await prompt(SELLER_B, first, 50_000n);
      startBuyer(OTHER);
      const second = await open(SELLER_B, 100_000n);
      startBuyer();
      const sign = vi.spyOn(wallet, 'signTypedData');
      await expect(startNegotiator().requestChannelClose(SELLER_B, conn, { channelId: second })).rejects.toThrow(/not the live channel/);
      expect(sign).not.toHaveBeenCalled();
      sign.mockRestore();
    });

    it('shows a seller\'s current channel of the deployment paid on', async () => {
      const first = await open(SELLER_B, 200_000n);
      await prompt(SELLER_B, first, 50_000n);
      startBuyer(OTHER);
      await prompt(SELLER_B, await open(SELLER_B, 200_000n), 90_000n);
      startBuyer();
      const node = new AntseedNode({ role: 'buyer', dataDir: dir });
      Object.assign(node, { _identity: identity, _channelStore: store, _buyerPaymentManager: manager });
      expect(node.getMeteringStatsByPeer(SELLER_B)).toMatchObject({ reservedUsdc: '200000', consumedUsdc: '50000' });
      // Also once it is retired, while the other one's stays active.
      manager.retireSession(SELLER_B, CHANNEL_STATUS.SETTLED, 50_000n);
      expect(node.getMeteringStatsByPeer(SELLER_B)).toMatchObject({ consumedUsdc: '50000', channelStatus: 'settled' });
    });
  });

  describe('a channel id in another hex case', () => {
    const RECASED = EXTERNAL.replace(/[a-f]/, (letter) => letter.toUpperCase());

    it.each([undefined, CAP])('is refused all the same when its channel is on another deployment (cap %s)', async (cap) => {
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000' }));
      startBuyer({ chainId: 8453, maxTotalBudgetUsdc: cap });
      await expectRefused(() => startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ channelId: RECASED, reserveMaxAmount: '100000' })), 'invalid-spending-auth-header');
      expect(store.getBuyerPaymentChannels(wallet.address)).toHaveLength(1);
    });

    it.each(['first', 'second'])('is the same channel, stored and counted once (used %s)', async (used) => {
      for (const channelId of used === 'first' ? [RECASED, EXTERNAL] : [EXTERNAL, RECASED]) await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ channelId, reserveMaxAmount: '200000' }));
      expect(store.getBuyerPaymentChannels(wallet.address).map((row) => row.sessionId)).toEqual([EXTERNAL]);
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 200_000n);
    });

    it('goes on with a channel an older release stored that way', async () => {
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000' }));
      const row = store.getChannel(EXTERNAL)!;
      removeRow(EXTERNAL);
      store.upsertChannel({ ...row, sessionId: RECASED });
      startBuyer();
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '200000' }));
      expect(store.getBuyerPaymentChannels(wallet.address)).toMatchObject([{ sessionId: RECASED, reserveMaxAmount: '200000' }]);
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 200_000n);
    });

    it('goes on with a channel another process on this deployment stored that way meanwhile', async () => {
      const paused = gate();
      const reading = gate();
      deposits = async () => { reading.open(); await paused.opened; return { available: 100_000_000n, reserved: 0n }; };
      const attempt = startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '200000' }));
      await reading.opened;
      startBuyer({ maxTotalBudgetUsdc: undefined });
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000' }));
      const theirs = store.getChannel(EXTERNAL)!;
      removeRow(EXTERNAL);
      store.upsertChannel({ ...theirs, sessionId: RECASED });
      paused.open();
      await attempt;
      expect(store.getBuyerPaymentChannels(wallet.address)).toMatchObject([{ sessionId: RECASED, reserveMaxAmount: '200000' }]);
    });

    it('counts a channel an older release stored in two rows once, with the higher one, until both have ended', async () => {
      await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000' }));
      const row = store.getChannel(EXTERNAL)!;
      store.upsertChannel({ ...row, sessionId: RECASED, reserveMaxAmount: '200000', highestReserveAmount: '200000' });
      for (const id of [EXTERNAL, RECASED]) chain.set(id, { status: CLOSED, settled: 10_000n });
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 200_000n);
      store.updateChannelStatus(EXTERNAL, CHANNEL_STATUS.SETTLED, '10000');
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 200_000n);
      store.updateChannelStatus(RECASED, CHANNEL_STATUS.SETTLED, '10000');
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 10_000n);
    });
  });

  describe('a header signed elsewhere that is stored before the cap is set', () => {
    const send = (fields: object): Promise<void> => startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere(fields));
    beforeEach(() => startBuyer({ maxTotalBudgetUsdc: undefined }));

    it('counts with the reserve of its batch', async () => {
      await send({ reserveMaxAmount: '100000', reserveBatch: batch('400000', '50000') });
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 400_000n);
    });

    it('counts with a top-up that has no salt', async () => {
      await send({ reserveMaxAmount: '300000' });
      await send({ reserveSalt: undefined, reserveMaxAmount: '400000' });
      startBuyer();
      expect(await manager.reserveBudgetLeft()).toBe(CAP - 400_000n);
    });

    it.each([
      ['a lower spend', { reserveSalt: undefined, cumulativeAmount: '0' }],
      ['a reserve at the same spend', { cumulativeAmount: '350000', reserveMaxAmount: '400000' }],
    ])('keeps the spend signed before it when it names %s', async (_what, fields) => {
      const signature = `0x${'77'.repeat(65)}`;
      await send({ reserveMaxAmount: '400000' });
      await send({ reserveSalt: undefined, cumulativeAmount: '350000', spendingAuthSig: signature });
      await send(fields);
      expect(store.getChannel(EXTERNAL)).toMatchObject({ authMax: '350000', latestSpendingAuthSig: signature });
      const a = await open(SELLER_A, 400_000n);
      startBuyer();
      await prompt(SELLER_A, a, 400_000n);
      expect(manager.getCumulativeAmount(SELLER_A)).toBe(CAP - 350_000n);
    });

    it('counts with the spend of its batch', async () => {
      const reserveBatch = batch('400000', '350000');
      await send({ reserveMaxAmount: '100000', reserveBatch });
      expect(store.getChannel(EXTERNAL)).toMatchObject({ authMax: '350000', latestSpendingAuthSig: reserveBatch.spendingAuthSig });
    });

    it('may still land until the deadline of its batch', async () => {
      const late = Math.floor(Date.now() / 1000) + 10_000;
      await send({ reserveMaxAmount: '100000', reserveBatch: batch('400000', '0', { deadline: late }) });
      expect(store.getChannel(EXTERNAL)?.deadline).toBe(late);
    });

    it.each([undefined, CAP])('takes no deadline from a batch that this wallet did not sign (cap %s)', async (cap) => {
      startBuyer({ maxTotalBudgetUsdc: cap });
      const reserveDeadline = Math.floor(Date.now() / 1000) + 900;
      await send({ reserveMaxAmount: '100000', reserveDeadline, reserveBatch: { ...batch('400000', '0'), deadline: Number.MAX_SAFE_INTEGER } });
      expect(store.getChannel(EXTERNAL)).toMatchObject({ deadline: reserveDeadline, highestReserveAmount: '400000' });
      expect(store.getChannel(EXTERNAL)?.latestReserveDeadline).toBeLessThanOrEqual(reserveDeadline);
    });

    it('takes nothing from a batch without amounts or a time in it', async () => {
      const reserveDeadline = Math.floor(Date.now() / 1000) + 900;
      await send({ reserveMaxAmount: '100000', reserveDeadline, reserveBatch: { ...batch('-1', 'x'), deadline: 'soon' } });
      expect(store.getChannel(EXTERNAL)).toMatchObject({ authMax: '0', highestReserveAmount: '100000', deadline: reserveDeadline });
    });
  });

  it.each([
    { when: 'with the cap', cap: CAP },
    { when: 'before the cap is set', cap: undefined },
  ])('keeps a channel whose header claims a deadline long past while the chain read is a block behind ($when)', async ({ cap }) => {
    startBuyer({ maxTotalBudgetUsdc: cap });
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveSalt: undefined, reserveDeadline: 0 }));
    await manager.handleAuthAck(SELLER_B, { channelId: EXTERNAL });
    startBuyer();
    // The chain does not show the channel yet.
    chain.set(EXTERNAL, NO_CHANNEL);
    await startNegotiator().reconcileChannelsWithChain();
    expect(store.getChannel(EXTERNAL)?.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
    await expectRefused(() => open(SELLER_A, CAP));
  });

  it.each([null, '0'])('counts a whole reserve step for a channel an older release stored with the reserve %s', async (reserveMaxAmount) => {
    await startNegotiator().applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000' }));
    store.upsertChannel({ ...store.getChannel(EXTERNAL)!, initialReserveAmount: reserveMaxAmount, reserveMaxAmount, confirmedReserveAmount: '0', highestReserveAmount: undefined });
    expect(store.getChannel(EXTERNAL)?.highestReserveAmount).toBeUndefined();
    startBuyer();
    expect(await manager.reserveBudgetLeft()).toBe(CAP - STEP);
  });

  it('keeps the higher of two parallel headers for one channel in a store that writes later', async () => {
    startBuyer({ maxTotalBudgetUsdc: 1_000_000n });
    const commit = store.commitAuthorization.bind(store);
    vi.spyOn(store, 'commitAuthorization').mockImplementation((async (...args: Parameters<typeof commit>) => {
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      commit(...args);
    }) as never);
    const negotiator = startNegotiator();
    await Promise.all([
      negotiator.applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '900000', cumulativeAmount: '500000' })),
      negotiator.applyExternalSpendingAuth(peer, conn, signedElsewhere({ reserveMaxAmount: '100000', cumulativeAmount: '10000' })),
    ]);
    expect(store.getChannel(EXTERNAL)).toMatchObject({ reserveMaxAmount: '900000', authMax: '500000' });
    startBuyer({ maxTotalBudgetUsdc: 1_000_000n });
    expect(await manager.reserveBudgetLeft()).toBe(100_000n);
  });

  describe('after a restart, pays in full once the chain shows an earlier channel cost less than was signed', () => {
    let current: string;
    /** Seller A's channel is signed to 300,000, closed at 50,000; seller B's holds 450,000. Then the buyer restarts. */
    beforeEach(async () => {
      const a = await open(SELLER_A);
      await prompt(SELLER_A, a, 300_000n);
      manager.retireSession(SELLER_A, CHANNEL_STATUS.SETTLED, 50_000n);
      chain.set(a, { status: CLOSED, settled: 50_000n });
      startBuyer({ maxReserveAmountUsdc: 450_000n });
      current = await open(SELLER_B, 450_000n);
      startBuyer({ maxReserveAmountUsdc: 450_000n });
    });

    it('for a delivered response', async () => {
      manager.recordDeliveredResponse(SELLER_B, 'served', { costUsdc: 400_000n });
      const { payload } = await manager.signPerRequestAuth(SELLER_B, { inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), requestId: 'served' });
      expect(payload.cumulativeAmount).toBe('400000');
    });

    it('for a seller\'s prompt', async () => {
      await prompt(SELLER_B, current, 400_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(400_000n);
    });

    it('for a 402 catch-up', async () => {
      await manager.extendCurrentSpendingAuth(SELLER_B, 10_000n, mux, 400_000n);
      expect(manager.getCumulativeAmount(SELLER_B)).toBe(400_000n);
    });
  });

  describe('with one-off videos opened by a reserve batch', () => {
    const PRICE = 2_000_000n;
    const FEE = 650_000n;
    const plan = computeOneOffChannelPlan(PRICE, 1_000_000n, 6_500n);
    const video = {
      context: { sellerPeerId: SELLER_B, service: 'video-model', provider: 'venice', serviceApiProtocol: 'venice-video', unitLimits: { video_generations: 1 } },
      requestFacts: { kind: 'video', video: { protocol: 'venice-video', action: 'create', duration: 5 } },
      unitModel: { version: 1, components: [{ unit: 'video_generations', priceUsd: 2 }] },
      estimatedCostUsdc: PRICE,
    } as never;
    const startVideoBuyer = (): void => startBuyer({ maxTotalBudgetUsdc: PRICE, maxReserveAmountUsdc: 1_000_000n });
    beforeEach(startVideoBuyer);

    async function create(requestId: string): Promise<string> {
      manager.trackRequestBilling(requestId, video);
      const channelId = await manager.openOneOffChannel(SELLER_B, requestId, plan, mux);
      await manager.handleAuthAck(SELLER_B, { channelId });
      manager.trackVideoJob(SELLER_B, 'venice-video', `job-${requestId}`, video, requestId);
      return channelId;
    }

    function deliver(requestId: string): void {
      expect(manager.trackVideoRetrieve(SELLER_B, 'venice-video', `job-${requestId}`, `get-${requestId}`)).toBe(true);
      expect(manager.recordVideoDelivered(SELLER_B, 'venice-video', `job-${requestId}`, `get-${requestId}`)).toBe('recorded');
    }

    const askForPrice = (requestId: string, channelId: string): Promise<void> => manager.handleNeedAuth(SELLER_B, {
      channelId, requiredCumulativeAmount: PRICE.toString(), currentAcceptedCumulative: FEE.toString(), deposit: PRICE.toString(),
      lastRequestCost: PRICE.toString(), requestId: `get-${requestId}`, billingUsage: { version: 1, units: { video_generations: '1' } } as never,
    }, mux);

    /** The seller delivers the video and asks for its price: what the buyer signs. */
    async function paidFor(requestId: string, channelId: string): Promise<string | undefined> {
      deliver(requestId);
      const before = sent.length;
      await askForPrice(requestId, channelId);
      return sent.slice(before).at(-1)?.cumulativeAmount;
    }

    it('does not take up on another deployment a video paid for on this one', async () => {
      const channelId = await create('earlier');
      startBuyer({ maxTotalBudgetUsdc: PRICE, maxReserveAmountUsdc: 1_000_000n, chainId: 8453 });
      expect(manager.getOneOffChannelForRequest(SELLER_B, 'earlier')).toBeNull();
      startVideoBuyer();
      expect(manager.getOneOffChannelForRequest(SELLER_B, 'earlier')).toBe(channelId);
    });

    it('pays for a delivered video after an earlier open failed at its balance read', async () => {
      deposits = async () => { throw new Error('RPC unavailable'); };
      const sign = vi.spyOn(wallet, 'signTypedData');
      await expectRefused(() => create('failed'), 'chain-rpc-unavailable');
      expect(sign).not.toHaveBeenCalled();
      sign.mockRestore();
      deposits = async () => ({ available: 100_000_000n, reserved: 0n });
      expect(await paidFor('retry', await create('retry'))).toBe(PRICE.toString());
    });

    it('pays for a delivered video after an earlier one could not be stored', async () => {
      vi.spyOn(store, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); });
      await expect(create('failed')).rejects.toThrow('disk full');
      expect(await paidFor('retry', await create('retry'))).toBe(PRICE.toString());
    });

    it('pays for a delivered video after a restart, when the refused one before it cost nothing', async () => {
      const refused = await create('refused');
      manager.retireOneOffChannel(refused);
      chain.set(refused, { status: CLOSED });
      const channelId = await create('second');
      startVideoBuyer();
      expect(await paidFor('second', channelId)).toBe(PRICE.toString());
    });

    it('signs no spend past the cap when the seller asks for the price twice at once', async () => {
      startBuyer({ maxTotalBudgetUsdc: undefined, maxReserveAmountUsdc: PRICE, maxPerRequestUsdc: PRICE });
      await open(SELLER_A, PRICE);
      const channelId = await create('twice');
      startBuyer({ maxTotalBudgetUsdc: PRICE, maxReserveAmountUsdc: PRICE, maxPerRequestUsdc: PRICE });

      const signing = [gate(), gate()];
      const release = [gate(), gate()];
      const sign = wallet.signTypedData.bind(wallet);
      let signed = 0;
      vi.spyOn(wallet, 'signTypedData').mockImplementation(async (...args) => {
        const turn = signed++;
        signing[turn]?.open();
        await release[turn]?.opened;
        if (turn === 0) throw new Error('signer failed');
        return sign(...args);
      });
      deliver('twice');
      // Both frames are under way; the first one's signature fails.
      const frames = Promise.allSettled([askForPrice('twice', channelId), askForPrice('twice', channelId)]);
      await signing[0]!.opened;
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      release[0]!.open();
      await signing[1]!.opened;

      // Meanwhile the other seller is paid for what it delivered.
      manager.recordDeliveredResponse(SELLER_A, 'chat', { costUsdc: PRICE - FEE });
      await manager.signPerRequestAuth(SELLER_A, { inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), requestId: 'chat' }).catch(() => {});
      release[1]!.open();
      await frames;
      vi.mocked(wallet.signTypedData).mockRestore();

      const spent = store.getBuyerPaymentChannels(wallet.address).reduce((sum, row) => sum + BigInt(row.authMax), 0n);
      expect(spent).toBeLessThanOrEqual(PRICE);
      expect(store.getChannel(channelId)?.authMax).toBe(PRICE.toString());
    });

    it('signs an opening with a single balance read', async () => {
      let reads = 0;
      deposits = async () => { reads += 1; return { available: 100_000_000n, reserved: 0n }; };
      await create('one');
      expect(reads).toBe(1);
      expect(sent.at(-1)?.reserveBatch).toMatchObject({ maxAmount: PRICE.toString(), cumulativeAmount: FEE.toString() });
    });
  });

  it('is passed from the node\'s payment settings to the buyer', () => {
    const payments = {
      enabled: true, rpcUrl: 'http://127.0.0.1:1',
      depositsAddress: `0x${'dd'.repeat(20)}`, channelsAddress: `0x${'cc'.repeat(20)}`, usdcAddress: `0x${'ee'.repeat(20)}`,
    };
    const configOf = (settings: object): BuyerPaymentConfig => (
      new AntseedNode({ role: 'buyer', dataDir: dir, payments: { ...payments, ...settings } }) as unknown as { _buyerPaymentConfig(dir: string): BuyerPaymentConfig }
    )._buyerPaymentConfig(dir);
    expect(configOf({ maxTotalBudgetUsdc: '500000' }).maxTotalBudgetUsdc).toBe(500_000n);
    expect(configOf({})).not.toHaveProperty('maxTotalBudgetUsdc');
  });

  /** The most one channel's headers sign, in themselves or in their reserve batches. */
  const signedMost = (auths: SpendingAuthPayload[]): { reserve: bigint; spend: bigint } => {
    const most = (values: Array<string | undefined>): bigint => values.reduce((x, y) => (BigInt(y ?? '0') > x ? BigInt(y!) : x), 0n);
    return {
      reserve: most(auths.flatMap((auth) => [auth.reserveMaxAmount, auth.reserveBatch?.maxAmount])),
      spend: most(auths.flatMap((auth) => [auth.cumulativeAmount, auth.reserveBatch?.cumulativeAmount])),
    };
  };
  /** The contract settles what was spent, and never more than the deposit. */
  const settledOf = (auths: SpendingAuthPayload[]): bigint => {
    const { reserve, spend } = signedMost(auths);
    return spend < reserve ? spend : reserve;
  };

  it.each([
    { what: 'its batch signs more', reserve: '100000', spend: '10000', reserveBatch: ['400000', '100000'], open: 400_000n, settled: 100_000n },
    { what: 'its batch signs less', reserve: '300000', spend: '90000', reserveBatch: ['200000', '20000'], open: 300_000n, settled: 90_000n },
    { what: 'its batch spends past the reserve', reserve: '100000', spend: '0', reserveBatch: ['50000', '150000'], open: 150_000n, settled: 100_000n },
  ])('counts a header signed elsewhere open and closed when $what', async ({ reserve, spend, reserveBatch: [maxAmount, cumulativeAmount], open: whole, settled }) => {
    const header = signedElsewhere({ reserveMaxAmount: reserve, cumulativeAmount: spend, reserveBatch: batch(maxAmount!, cumulativeAmount!) });
    await startNegotiator().applyExternalSpendingAuth(peer, conn, header);
    expect(await manager.reserveBudgetLeft()).toBe(CAP - whole);
    const auth = JSON.parse(atob(header)) as SpendingAuthPayload;
    expect(settledOf([auth])).toBe(settled);
    manager.retireSession(SELLER_B, CHANNEL_STATUS.SETTLED);
    chain.set(EXTERNAL, { buyer: wallet.address, status: CLOSED, settled: settledOf([auth]) });
    expect(await manager.reserveBudgetLeft()).toBe(CAP - settled);
  });

  /** More seeds: BUDGET_FUZZ_SEEDS=600, from BUDGET_FUZZ_FROM. */
  it('never has more signed than the cap, whatever happens in which order', async () => {
    const seeds = Number(process.env.BUDGET_FUZZ_SEEDS ?? 40);
    const from = Number(process.env.BUDGET_FUZZ_FROM ?? 1);
    const sellers = ['a1', 'b2', 'c3'].map((byte) => toPeerId(byte.repeat(20)));
    const config = { maxTotalBudgetUsdc: 1_000_000n, maxReserveAmountUsdc: STEP };
    let signatures = 0;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    for (let seed = from; seed < from + seeds; seed++) {
      let state = seed * 0x9e3779b1;
      const random = (): number => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
      };
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const amount = (max: bigint): bigint => (BigInt(Math.floor(random() * 20) + 1) * max) / 20n;

      // Another wallet's rows never count, so each seed starts from an empty history.
      store.close();
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), 'buyer-total-budget-'));
      store = new ChannelStore(dir);
      sent = [];
      chain = new Map();
      beforeRead = async () => { await new Promise<void>((resolve) => { setImmediate(resolve); }); };
      startBuyer(config);

      /** What the sellers hold in signatures, in total: the highest per channel, or what a closed one settled. One that never landed holds only what can still land. */
      const held = (limit: 'reserve' | 'spend'): bigint => {
        const now = Math.floor(Date.now() / 1000);
        const landable = new Set(sent.filter((auth) => Math.max(auth.reserveDeadline ?? 0, auth.reserveBatch?.deadline ?? 0) >= now).map((auth) => auth.channelId));
        return [...new Set(sent.map((auth) => auth.channelId))].reduce((sum, id) => {
          if (chain.get(id)?.status === CLOSED) return sum + chain.get(id)!.settled!;
          if (chain.get(id) === NO_CHANNEL && !landable.has(id)) return sum;
          return sum + signedMost(sent.filter((auth) => auth.channelId === id))[limit];
        }, 0n);
      };
      const external = async (seller: string, id: string): Promise<void> => {
        // A new channel's id is half of the time the one of its salt, as when the header really opens it.
        const channelId = !store.getChannel(id) && random() < 0.5 ? computeChannelId(wallet.address, `0x${seller}`, id) : id;
        const negotiator = startNegotiator();
        vi.spyOn(negotiator, 'getOrCreatePaymentMux').mockReturnValue(mux as never);
        const maxAmount = amount(600_000n);
        const reserveDeadline = Math.floor(Date.now() / 1000) + 900 + Math.floor(random() * 6_000);
        const fields = {
          channelId, cumulativeAmount: amount(100_000n).toString(), reserveMaxAmount: maxAmount.toString(), reserveDeadline,
          reserveSalt: random() < 0.5 ? undefined : id,
          ...(random() < 0.3 ? { reserveBatch: batch(amount(600_000n).toString(), amount(100_000n).toString(), { channelId }) } : {}),
        };
        // Really signed by this wallet, or its deadline would bind nobody.
        const spendingAuthSig = await signReserveAuth(wallet, channelsDomain, { channelId, maxAmount, deadline: BigInt(reserveDeadline) });
        return negotiator.applyExternalSpendingAuth({ peerId: seller, lastSeen: 0, providers: ['openai'] } as never, conn, signedElsewhere({ ...fields, spendingAuthSig }));
      };
      const opening = new Set<string>();
      const step = async (): Promise<unknown> => {
        const seller = pick(sellers);
        const channelId = manager.getActiveSession(seller)?.sessionId;
        if (!channelId) {
          // One opening per seller at a time, as under the negotiator's lock.
          if (opening.has(seller)) return;
          opening.add(seller);
          return (random() < 0.8 ? open(seller, amount(STEP)) : external(seller, `0x${seed.toString(16).padStart(60, '0')}${Math.floor(random() * 65_536).toString(16).padStart(4, '0')}`)).finally(() => opening.delete(seller));
        }
        switch (pick(['topUp', 'topUp', 'replayOpening', 'replayPending', 'prompt', 'prompt', 'external', 'land', 'retire', 'close'] as const)) {
          case 'topUp': return manager.topUpReserve(seller, mux);
          case 'replayOpening': return manager.resendReserveAuth(seller, mux);
          case 'replayPending': return manager.resendPendingReserveAuth(seller, mux);
          case 'prompt': return prompt(seller, channelId, amount(STEP));
          case 'external': return external(seller, channelId);
          case 'land': return manager.reconcileReserveAmount(seller, BigInt(manager.getActiveSession(seller)?.reserveMaxAmount ?? '0'));
          case 'retire':
            if (chain.get(channelId)?.status !== CLOSED) chain.set(channelId, random() < 0.5 ? { status: OPEN } : NO_CHANNEL);
            return manager.retireSession(seller, CHANNEL_STATUS.GHOST);
          case 'close': {
            const settled = settledOf(sent.filter((auth) => auth.channelId === channelId));
            manager.retireSession(seller, CHANNEL_STATUS.SETTLED);
            if (chain.get(channelId)?.status !== CLOSED) chain.set(channelId, { status: CLOSED, settled });
          }
        }
      };
      for (let turn = 0; turn < 30; turn++) {
        // Up to three at once, refusals included: only what was sent matters.
        await Promise.allSettled(Array.from({ length: 1 + Math.floor(random() * 3) }, step));
        expect(held('reserve'), `reserves, seed ${seed}, turn ${turn}`).toBeLessThanOrEqual(config.maxTotalBudgetUsdc);
        expect(held('spend'), `spends, seed ${seed}, turn ${turn}`).toBeLessThanOrEqual(config.maxTotalBudgetUsdc);
        if (random() < 0.2) startBuyer(config);
        // Often within a signature's lifetime, sometimes past it and the hour the buyer waits.
        vi.setSystemTime(Date.now() + Math.floor(random() * (random() < 0.2 ? 6_000_000 : 600_000)));
      }
      signatures += sent.length;
    }
    // Not vacuous.
    expect(signatures).toBeGreaterThan(seeds * 10);
  }, 120_000);
});
