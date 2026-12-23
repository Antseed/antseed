import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Wallet, ZeroAddress } from 'ethers';
import { BuyerRequestHandler } from '@antseed/buyer-core/buyer-request-handler';
import { computeOneOffChannelPlan } from '@antseed/protocol/messages';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator, type Handle402Result } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from '../src/payments/channel-store.js';
import type { ChannelsClient, ChannelInfo } from '../src/payments/evm/channels-client.js';
import type { DepositsClient } from '../src/payments/evm/deposits-client.js';
import type { Identity } from '../src/p2p/identity.js';
import type { PeerConnection } from '../src/p2p/connection-manager.js';
import { FrameDecoder } from '../src/p2p/message-protocol.js';
import * as codec from '../src/p2p/payment-codec.js';
import { ConnectionState } from '../src/types/connection.js';
import { MessageType } from '../src/types/protocol.js';
import { toPeerId, type PeerInfo } from '../src/types/peer.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../src/types/http.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const SELLER = toPeerId('b'.repeat(40));
/** The opening reserve, and the step each top-up adds. */
const RESERVE = 1_000_000n;
const PRICING = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
const PEER = {
  peerId: SELLER,
  lastSeen: Date.now(),
  providers: ['openai'],
  defaultInputUsdPerMillion: 3,
  defaultOutputUsdPerMillion: 15,
} as PeerInfo;
const REQUEST: SerializedHttpRequest = {
  requestId: 'req-402',
  method: 'POST',
  path: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: enc.encode(JSON.stringify({ model: 'gpt-4', messages: [{ role: 'user', content: 'hi' }] })),
};

/**
 * The buyer's end of one connection to the seller. It records the payment
 * frames the buyer sends and, like PeerConnection, refuses to send once it
 * is down. The seller declines every close request it gets as busy, unless
 * it is `idle`.
 */
interface SellerConnection {
  conn: PeerConnection & { state: ConnectionState };
  /** Cumulative amounts of the SpendingAuths sent on this connection (not the reserve authorizations). */
  spendingAuths(): string[];
  /** Ceilings of the reserve authorizations sent on this connection. */
  reserveAuths(): string[];
  /** Cumulative amounts of the close requests sent on this connection. */
  closeRequests(): string[];
  /** Answer close requests (default) or leave them waiting, as a seller that went down would. */
  answerCloses: boolean;
  /** When it answers them. */
  closesAnswered: Promise<void>;
  /**
   * A seller with nothing in flight: like the real one, it closes at the amount
   * of a close request that the deposit covers and that pays for all it
   * `served`, declines it as pending_auth otherwise, and acknowledges a new
   * channel's reserve.
   */
  idle: boolean;
  /** What the seller served on the channel, for a close request it gets while `idle`. */
  served: bigint;
  /**
   * The connection drops, and the node tells the negotiator, as it does on a
   * failed connection. With `teardown` false it does not: the node skips the
   * teardown when a new connection to the seller was wired before this one's
   * close event.
   */
  drop(teardown?: boolean): void;
}

function chainInfo(deposit: bigint): ChannelInfo {
  return {
    buyer: '0x' + '11'.repeat(20),
    seller: '0x' + '22'.repeat(20),
    deposit,
    settled: 0n,
    metadataHash: '0x' + '00'.repeat(32),
    deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    settledAt: 0n,
    closeRequestedAt: 0n,
    status: 1,
  };
}

/** The seller's budget-exhausted 402: it served `spent` on the channel and holds an authorization for less. */
function catchUp402(channelId: string, spent: bigint, accepted: bigint): SerializedHttpResponse {
  return {
    requestId: REQUEST.requestId,
    statusCode: 402,
    headers: { 'content-type': 'application/json' },
    body: enc.encode(JSON.stringify({
      error: 'payment_required',
      minBudgetPerRequest: '10000',
      suggestedAmount: RESERVE.toString(),
      requiredCumulativeAmount: spent.toString(),
      currentSpent: spent.toString(),
      currentAcceptedCumulative: accepted.toString(),
      channelId,
    })),
  };
}

/** The 402 of a seller with no channel for the buyer: it names none. */
function missingSession402(): SerializedHttpResponse {
  return {
    requestId: REQUEST.requestId,
    statusCode: 402,
    headers: { 'content-type': 'application/json' },
    body: enc.encode(JSON.stringify({ error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: RESERVE.toString() })),
  };
}

/** A 402 whose payment terms follow in a PaymentRequired frame of their own. */
function termsToFollow402(): SerializedHttpResponse {
  return {
    requestId: REQUEST.requestId,
    statusCode: 402,
    headers: { 'content-type': 'application/json' },
    body: enc.encode(JSON.stringify({ error: 'payment_required' })),
  };
}

/** A seller's prompt for a higher authorization. */
const NEED_AUTH = codec.encodeNeedAuth({
  channelId: '0x' + '11'.repeat(32),
  requiredCumulativeAmount: '600000',
  currentAcceptedCumulative: '500000',
  deposit: RESERVE.toString(),
});

/** An answer the buyer owes the seller for. */
function billableResponse(): SerializedHttpResponse {
  return {
    requestId: 'req-2',
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 0, completion_tokens: 100 } })),
  };
}

/** 'sent' for a close request that got an answer, or the error it failed with. */
function outcomeOfClose(close: Promise<unknown>): Promise<string> {
  return close.then(() => 'sent', (err: Error) => err.message);
}

/** What a 402 ended in: a retry, the reason of the answer the buyer returned instead, or the error it failed with. */
function outcomeOf(handled: Promise<Handle402Result>): Promise<string> {
  return handled.then(
    (result) => result.action === 'retry'
      ? 'retry'
      : `return ${(JSON.parse(dec.decode(result.response.body)) as { reason?: string }).reason ?? result.response.statusCode}`,
    (err: unknown) => `error ${err instanceof Error ? err.message : String(err)}`,
  );
}

describe('buyer recovery of a channel the seller asks to catch up on', () => {
  let tempDir: string;
  let identity: Identity;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let negotiator: BuyerPaymentNegotiator;
  let channels: { getSession: ReturnType<typeof vi.fn> };
  /** The channel's deposit on-chain right now. */
  let deposit: bigint;
  let getBuyerBalance: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'buyer-payment-recovery-'));
    const wallet = Wallet.createRandom();
    identity = {
      peerId: toPeerId(wallet.address.slice(2).toLowerCase()),
      privateKey: new Uint8Array(32),
      wallet,
    } as unknown as Identity;
    store = new ChannelStore(tempDir);
    deposit = 0n;
    channels = { getSession: vi.fn(async () => chainInfo(deposit)) };
    startBuyer();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    negotiator.cleanup();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Start the buyer on the store, as the node does each time it starts. */
  function startBuyer(channelsContractAddress = '0x' + 'cc'.repeat(20)): void {
    manager = new BuyerPaymentManager(identity, {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      channelsContractAddress,
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      chainId: 31337,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: 100_000n,
      maxReserveAmountUsdc: RESERVE,
      dataDir: tempDir,
    }, store);
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 10n ** 12n, reserved: 0n });
    // The channel's reserve is still locked.
    getBuyerBalance = vi.fn(async () => ({ available: 10n ** 12n, reserved: deposit, lastActivityAt: 0n }));
    const deposits = { getBuyerBalance };
    negotiator = new BuyerPaymentNegotiator(
      identity,
      manager,
      deposits as unknown as DepositsClient,
      channels as unknown as ChannelsClient,
      store,
      {},
      { emit: vi.fn() },
    );
  }

  function sellerConnection(): SellerConnection {
    const decoder = new FrameDecoder();
    const frames: Array<{ type: number; payload: Uint8Array }> = [];
    const conn = {
      state: ConnectionState.Open,
      send(data: Uint8Array): void {
        if (conn.state !== ConnectionState.Open) throw new Error(`Cannot send in state ${conn.state}`);
        for (const frame of decoder.feed(data)) {
          frames.push(frame);
          if (frame.type === MessageType.CloseChannelRequest && seller.answerCloses) {
            const { channelId, cumulativeAmount } = codec.decodeCloseChannelRequest(frame.payload);
            const amount = BigInt(cumulativeAmount ?? '0');
            const closes = seller.idle && amount <= deposit && amount >= seller.served;
            void seller.closesAnswered.then(() => negotiator.getPaymentMux(SELLER)?.handleFrame({
              type: MessageType.CloseChannelResult,
              messageId: 0,
              payload: codec.encodeCloseChannelResult(closes
                ? { version: 1, channelId, status: 'closed', finalAmount: cumulativeAmount ?? '0' }
                : {
                  version: 1,
                  channelId,
                  status: 'rejected',
                  ...(seller.idle
                    ? { code: 'pending_auth', reason: 'unsigned spend outstanding' }
                    : { code: 'busy', reason: 'a request is still being served on this channel' }),
                }),
            }));
          }
          if (frame.type === MessageType.SpendingAuth && seller.idle) {
            const { channelId, reserveMaxAmount } = codec.decodeSpendingAuth(frame.payload);
            if (reserveMaxAmount != null) queueMicrotask(() => void manager.handleAuthAck(SELLER, { channelId }));
          }
        }
      },
      on(): void {},
      off(): void {},
    };
    const ofType = (type: number) => frames.filter((frame) => frame.type === type);
    const auths = () => ofType(MessageType.SpendingAuth).map((frame) => codec.decodeSpendingAuth(frame.payload));
    const seller: SellerConnection = {
      conn: conn as unknown as SellerConnection['conn'],
      spendingAuths: () => auths().filter((auth) => auth.reserveMaxAmount == null).map((auth) => auth.cumulativeAmount),
      reserveAuths: () => auths().flatMap((auth) => auth.reserveMaxAmount != null ? [auth.reserveMaxAmount] : []),
      closeRequests: () => ofType(MessageType.CloseChannelRequest).map((frame) => codec.decodeCloseChannelRequest(frame.payload).cumulativeAmount ?? '0'),
      answerCloses: true,
      closesAnswered: Promise.resolve(),
      idle: false,
      served: 0n,
      drop(teardown = true): void {
        conn.state = ConnectionState.Failed;
        if (teardown) negotiator.onPeerDisconnect(SELLER);
      },
    };
    return seller;
  }

  /** A channel the seller opened at RESERVE on `seller`'s connection, with `signed` authorized on it. */
  async function openChannel(seller: SellerConnection, signed: bigint): Promise<string> {
    const pmux = negotiator.getOrCreatePaymentMux(SELLER, seller.conn);
    const channelId = await manager.authorizeSpending(SELLER, pmux, 10_000n, PRICING);
    await manager.handleAuthAck(SELLER, { channelId });
    deposit = RESERVE;
    if (signed > 0n) await sign(signed, seller);
    return channelId;
  }

  /** Sign up to `cumulative`, as an earlier catch-up with requests in flight did. */
  async function sign(cumulative: bigint, seller: SellerConnection): Promise<void> {
    await manager.extendCurrentSpendingAuth(SELLER, 10_000n, negotiator.getOrCreatePaymentMux(SELLER, seller.conn), cumulative, undefined, 32);
    expect(manager.getCumulativeAmount(SELLER)).toBe(cumulative);
  }

  /** The buyer asks for a top-up of RESERVE; `landed` says whether the seller's topUp() is on-chain yet. */
  async function topUp(seller: SellerConnection, landed: boolean): Promise<void> {
    await manager.topUpReserve(SELLER, negotiator.getOrCreatePaymentMux(SELLER, seller.conn));
    expect(manager.getReserveCeiling(SELLER)).toBe(2n * RESERVE);
    if (!landed) return;
    deposit = 2n * RESERVE;
    await manager.reconcileReserveAmount(SELLER, deposit);
  }

  /** The seller sends the terms of a budget-exhausted 402 in a PaymentRequired frame. */
  function sendTerms(channelId: string, spent: bigint, accepted: bigint): void {
    negotiator.getPaymentMux(SELLER)!.handleFrame({
      type: MessageType.PaymentRequired,
      messageId: 0,
      payload: codec.encodePaymentRequired({
        minBudgetPerRequest: '10000',
        suggestedAmount: RESERVE.toString(),
        requestId: REQUEST.requestId,
        requiredCumulativeAmount: spent.toString(),
        currentSpent: spent.toString(),
        currentAcceptedCumulative: accepted.toString(),
        channelId,
      }),
    });
  }

  /** One chain read of the channel answered by a node a block behind, from before the top-up landed. */
  function nextReadLags(staleDeposit: bigint): void {
    channels.getSession.mockImplementationOnce(async () => chainInfo(staleDeposit));
  }

  /** Hold the next chain read of the channel until `release`; `started` resolves once the read began. */
  function holdNextRead(): { started: Promise<void>; release(): void } {
    let begin!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    channels.getSession.mockImplementationOnce(async () => {
      begin();
      await held;
      return chainInfo(deposit);
    });
    return { started, release };
  }

  describe('a channel with a top-up', () => {
    it('keeps a deposit an earlier read showed while a second top-up is still mining', async () => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 0n);
      await topUp(seller, false);
      // A second top-up, stacked on the first, then a read shows the first one landed.
      await manager.topUpReserve(SELLER, negotiator.getOrCreatePaymentMux(SELLER, seller.conn));
      deposit = 2n * RESERVE;
      await manager.reconcileReserveAmount(SELLER, deposit);

      await manager.reconcileReserveAmount(SELLER, RESERVE);
      const afterRead = { ceiling: manager.getReserveCeiling(SELLER), stored: store.getChannel(channelId)?.confirmedReserveAmount };
      // A 402 recovery then replays the second top-up.
      await manager.resendPendingReserveAuth(SELLER, negotiator.getOrCreatePaymentMux(SELLER, seller.conn));

      expect({ afterRead, storedAfterReplay: store.getChannel(channelId)?.confirmedReserveAmount }).toEqual({
        // The second top-up is still on its way: its ceiling stands.
        afterRead: { ceiling: 3n * RESERVE, stored: (2n * RESERVE).toString() },
        storedAfterReplay: (2n * RESERVE).toString(),
      });
    });

    it('keeps the reserve the chain confirmed when the buyer restarts', async () => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 0n);
      await topUp(before, true);
      await sign(1_500_000n, before);

      // The buyer restarts, and its first read comes from a node a block behind.
      startBuyer();
      const after = sellerConnection();
      nextReadLags(RESERVE);
      const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 1_500_000n, 900_000n), PEER, after.conn, REQUEST));

      expect({ outcome, closeRequests: after.closeRequests(), resent: after.spendingAuths() }).toEqual({
        outcome: 'retry',
        closeRequests: [],
        resent: ['1500000'],
      });
    });

    it('closes at the deposit the chain has when a top-up a read showed is rolled back', async () => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 0n);
      await topUp(seller, true);
      await sign(1_500_000n, seller);
      const sentBefore = seller.spendingAuths().length;
      deposit = RESERVE;
      seller.idle = true;
      // The deposit still covers what the seller served, but not what the buyer
      // signed: the seller cannot accept the resend, and asks again.
      seller.served = 950_000n;
      const ask = () => outcomeOf(negotiator.handle402(catchUp402(channelId, seller.served, 900_000n), PEER, seller.conn, REQUEST));

      const first = await ask();
      const resent = seller.spendingAuths().slice(sentBefore);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
      const second = await ask();

      const closed = store.getChannel(channelId);
      expect({
        first,
        resent,
        second,
        closeRequests: seller.closeRequests(),
        closed: { status: closed?.status, settledAmount: closed?.settledAmount },
        replaced: manager.getActiveSession(SELLER)?.sessionId !== channelId,
      }).toEqual({
        first: 'retry',
        resent: ['1500000'],
        // A close the seller and the contract accept, and a new channel for the request.
        second: 'retry',
        closeRequests: [RESERVE.toString()],
        closed: { status: CHANNEL_STATUS.SETTLED, settledAmount: RESERVE.toString() },
        replaced: true,
      });
    });

    it('keeps the deposit a read confirmed while a second top-up was being prepared', async () => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 0n);
      await topUp(seller, false);
      const pmux = negotiator.getOrCreatePaymentMux(SELLER, seller.conn);
      const stored = () => store.getChannel(channelId)?.confirmedReserveAmount;
      // The second top-up has counted the first as outstanding, and waits on the balance.
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const balance = vi.spyOn(manager, 'getBalance').mockImplementationOnce(async () => {
        await held;
        return { available: 10n ** 12n, reserved: 0n };
      });
      const calls = balance.mock.calls.length;
      const second = manager.topUpReserve(SELLER, pmux);
      await vi.waitFor(() => expect(balance.mock.calls.length).toBe(calls + 1));
      // Meanwhile a parallel 402's read shows the first one landed.
      deposit = 2n * RESERVE;
      await manager.reconcileReserveAmount(SELLER, deposit);
      release();
      await second;
      const afterTopUp = stored();
      await manager.reconcileReserveAmount(SELLER, RESERVE);
      await manager.resendPendingReserveAuth(SELLER, pmux);

      expect({ afterTopUp, afterReplay: stored(), ceiling: manager.getReserveCeiling(SELLER) }).toEqual({
        afterTopUp: '2000000',
        afterReplay: '2000000',
        ceiling: 3n * RESERVE,
      });
    });

    it.each([
      { state: 'the top-up landed and the read lags it', landed: true, replayed: [], topUpPending: false, confirmed: '2000000' },
      { state: 'the top-up is still mining', landed: false, replayed: ['2000000'], topUpPending: true, confirmed: '1000000' },
    ])('resends an authorization the reserve covers instead of closing the channel: $state', async ({ landed, replayed, topUpPending, confirmed }) => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 0n);
      await topUp(seller, landed);
      // Signed past the opening reserve, against the top-up.
      await sign(1_500_000n, seller);
      const sentBefore = seller.spendingAuths().length;
      const reservesBefore = seller.reserveAuths().length;
      if (landed) nextReadLags(RESERVE);

      const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 1_500_000n, 900_000n), PEER, seller.conn, REQUEST));

      expect({
        outcome,
        closeRequests: seller.closeRequests(),
        // The seller needs a top-up still on its way to accept what is resent.
        replayed: seller.reserveAuths().slice(reservesBefore),
        resent: seller.spendingAuths().slice(sentBefore),
        status: store.getChannel(channelId)?.status,
        topUpPending: manager.hasPendingReserveAuth(SELLER),
        confirmed: store.getChannel(channelId)?.confirmedReserveAmount,
      }).toEqual({
        outcome: 'retry',
        closeRequests: [],
        replayed,
        resent: ['1500000'],
        status: CHANNEL_STATUS.ACTIVE,
        topUpPending,
        confirmed,
      });
    });

    it('answers a repeated 402 while a top-up is mining with its replay, then with a close at the deposit', async () => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 0n);
      await topUp(seller, false);
      await sign(1_500_000n, seller);
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      /** The 402 arrives `ms` after the first one: what the buyer answers it with, and sends for it. */
      const askedAt = async (ms: number) => {
        clock.mockReturnValue(start + ms);
        const sent = [seller.reserveAuths, seller.spendingAuths, seller.closeRequests].map((list) => ({ list, before: list().length }));
        const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 1_500_000n, 900_000n), PEER, seller.conn, REQUEST));
        const [topUps, spendingAuths, closes] = sent.map(({ list, before }) => list().slice(before));
        return { outcome, topUps, spendingAuths, closes };
      };

      expect([await askedAt(0), await askedAt(6_999), await askedAt(7_000), await askedAt(7_001)]).toEqual([
        { outcome: 'retry', topUps: ['2000000'], spendingAuths: ['1500000'], closes: [] },
        { outcome: 'retry', topUps: ['2000000'], spendingAuths: [], closes: [] },
        // The contract refuses a close above the deposit, which is still the opening reserve.
        { outcome: 'return existing_channel_still_active', topUps: ['2000000'], spendingAuths: [], closes: ['1000000'] },
        // The seller declined the close: the next 402 starts over with a resend.
        { outcome: 'retry', topUps: ['2000000'], spendingAuths: ['1500000'], closes: [] },
      ]);
    });

    it('resends while a parallel 402 reads the chain before the top-up lands', async () => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 0n);
      await topUp(seller, false);
      await sign(1_500_000n, seller);
      // Two 402s of the burst: the second reads the chain once the first has
      // replayed the top-up, and replays it only once the first has decided.
      const secondRead = holdNextRead();
      const replay = manager.resendPendingReserveAuth.bind(manager);
      let secondAtReplay!: () => void;
      const secondReconciled = new Promise<void>((resolve) => { secondAtReplay = resolve; });
      let first!: Promise<string>;
      vi.spyOn(manager, 'resendPendingReserveAuth')
        .mockImplementationOnce(async (peerId, pmux) => {
          const replayed = await replay(peerId, pmux);
          secondRead.release();
          await secondReconciled;
          return replayed;
        })
        .mockImplementationOnce(async (peerId, pmux) => {
          secondAtReplay();
          await first;
          return replay(peerId, pmux);
        });
      const reservesBefore = seller.reserveAuths().length;
      const second = outcomeOf(negotiator.handle402(catchUp402(channelId, 1_500_000n, 900_000n), PEER, seller.conn, REQUEST));
      await secondRead.started;
      first = outcomeOf(negotiator.handle402(catchUp402(channelId, 1_500_000n, 900_000n), PEER, seller.conn, REQUEST));

      expect({
        first: await first,
        second: await second,
        replayed: seller.reserveAuths().slice(reservesBefore),
        closeRequests: seller.closeRequests(),
      }).toEqual({
        first: 'retry',
        second: 'retry',
        replayed: ['2000000', '2000000'],
        closeRequests: [],
      });
    });

    it('still closes at the deposit a channel whose signed amount no reserve covers', async () => {
      const seller = sellerConnection();
      // Signed 1.5 USDC on a 1 USDC channel, with no top-up on its way (for
      // example after a restart that lost the top-up): the seller can never
      // accept it, and the contract refuses a close above the deposit.
      const channelId = await openChannel(seller, 0n);
      const row = store.getChannel(channelId)!;
      const overSigned: StoredChannel = { ...row, authMax: '1500000', updatedAt: Date.now() };
      store.upsertChannel(overSigned);
      manager.adoptPersistedAuthorization(overSigned);

      const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 1_200_000n, 900_000n), PEER, seller.conn, REQUEST));

      expect({ outcome, closeRequests: seller.closeRequests() }).toEqual({
        outcome: 'return existing_channel_still_active',
        closeRequests: [RESERVE.toString()],
      });
    });
  });

  it('retries a 402 from the same burst that waited on a slow chain read, instead of closing the channel', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST))).toBe('retry');
    // Another 402 of the burst arrived with the first, but its chain read takes
    // longer than the settle window.
    const arrived = Date.now();
    const read = holdNextRead();
    const sibling = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
    await read.started;
    vi.spyOn(Date, 'now').mockReturnValue(arrived + 10_000);
    read.release();

    expect({ outcome: await sibling, closeRequests: seller.closeRequests() }).toEqual({ outcome: 'retry', closeRequests: [] });
  });

  it('retries a 402 from the same burst whose terms came after the settle window, instead of closing the channel', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const resentAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(resentAt);
    expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST))).toBe('retry');
    // Another 402 of the burst arrives inside the settle window; its terms
    // come in a frame of their own after the window ends.
    clock.mockReturnValue(resentAt + 6_000);
    const sibling = outcomeOf(negotiator.handle402(termsToFollow402(), PEER, seller.conn, REQUEST));
    clock.mockReturnValue(resentAt + 7_500);
    sendTerms(channelId, 500_000n, 400_000n);

    expect({ outcome: await sibling, closeRequests: seller.closeRequests() }).toEqual({ outcome: 'retry', closeRequests: [] });
  });

  it('resends again after a resend that failed on a live connection, instead of closing the channel', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const sentBefore = seller.spendingAuths().length;
    // The resend fails before anything is sent, as when the store refuses the write.
    vi.spyOn(manager, 'resendCurrentSpendingAuth').mockRejectedValueOnce(new Error('could not store the authorization'));
    expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST)))
      .toBe('error could not store the authorization');

    // The seller asks again, after the time a resend would have had to land.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));

    expect({ outcome, closeRequests: seller.closeRequests(), resent: seller.spendingAuths().slice(sentBefore) }).toEqual({
      outcome: 'retry',
      closeRequests: [],
      resent: ['500000'],
    });
  });

  it.each([
    { sent: true, first: 'retry', sibling: 'retry', resent: ['500000'] },
    { sent: false, first: 'error could not store the authorization', sibling: 'error could not store the authorization', resent: [] },
  ])('waits for a resend still queued behind other signing, and closes nothing (sent: $sent)', async ({ sent, first, sibling, resent }) => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const sentBefore = seller.spendingAuths().length;
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const resend = manager.resendCurrentSpendingAuth.bind(manager);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const checked = vi.spyOn(manager, 'getSellerAcceptedCumulative');
    const queued = vi.spyOn(manager, 'resendCurrentSpendingAuth').mockImplementationOnce(async (peerId, pmux) => {
      await held;
      if (!sent) throw new Error('could not store the authorization');
      return resend(peerId, pmux);
    });
    const answered: string[] = [];
    const ask = () => {
      const outcome = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
      void outcome.then((value) => answered.push(value));
      return outcome;
    };

    const outcomes = [ask()];
    await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(1));
    // One 402 inside the settle window, one past it, with nothing sent yet.
    clock.mockReturnValue(start + 2_000);
    outcomes.push(ask());
    clock.mockReturnValue(start + 8_000);
    outcomes.push(ask());
    await vi.waitFor(() => expect(checked).toHaveBeenCalledTimes(3));
    const beforeSend = { answered: [...answered], closeRequests: seller.closeRequests() };
    release();

    expect({
      beforeSend,
      outcomes: await Promise.all(outcomes),
      resent: seller.spendingAuths().slice(sentBefore),
      closeRequests: seller.closeRequests(),
    }).toEqual({
      beforeSend: { answered: [], closeRequests: [] },
      outcomes: [first, sibling, sibling],
      resent,
      closeRequests: [],
    });

    if (!sent) return;
    // The settle window runs from the send, at 8 s, not from when it was queued.
    clock.mockReturnValue(start + 14_999);
    expect(await ask()).toBe('retry');
    expect(seller.closeRequests()).toEqual([]);
    clock.mockReturnValue(start + 15_000);
    await ask();
    expect(seller.closeRequests()).toEqual(['500000']);
  });

  it('shares one close between parallel 402s that both come after the settle window', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const ask = () => outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
    expect(await ask()).toBe('retry');
    seller.idle = true;
    seller.served = 500_000n;
    let answer!: () => void;
    seller.closesAnswered = new Promise((resolve) => { answer = resolve; });
    const reservesBefore = seller.reserveAuths().length;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);

    const asks = Promise.all([ask(), ask()]);
    await vi.waitFor(() => expect(seller.closeRequests()).toHaveLength(1));
    answer();

    expect({
      outcomes: await asks,
      closeRequests: seller.closeRequests(),
      closed: store.getChannel(channelId)?.status,
      opened: seller.reserveAuths().slice(reservesBefore),
    }).toEqual({
      outcomes: ['retry', 'retry'],
      closeRequests: ['500000'],
      closed: CHANNEL_STATUS.SETTLED,
      opened: [RESERVE.toString()],
    });
  });

  it('waits for a close a parallel 402 asked for while this one read the chain, and sends nothing more', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const ask = () => outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
    expect(await ask()).toBe('retry');
    seller.idle = true;
    seller.served = 500_000n;
    let answer!: () => void;
    seller.closesAnswered = new Promise((resolve) => { answer = resolve; });
    const sentBefore = { auths: seller.spendingAuths().length, reserves: seller.reserveAuths().length };
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);

    const read = holdNextRead();
    let lateAnswered = false;
    const late = ask().finally(() => { lateAnswered = true; });
    await read.started;
    const closing = ask();
    await vi.waitFor(() => expect(seller.closeRequests()).toHaveLength(1));
    const reconciled = vi.spyOn(manager, 'reconcileReserveAmount');
    read.release();
    await vi.waitFor(() => expect(reconciled).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    const whileClosing = { lateAnswered, auths: seller.spendingAuths().slice(sentBefore.auths) };
    answer();

    expect({
      whileClosing,
      outcomes: await Promise.all([closing, late]),
      closeRequests: seller.closeRequests(),
      opened: seller.reserveAuths().slice(sentBefore.reserves),
    }).toEqual({
      whileClosing: { lateAnswered: false, auths: [] },
      outcomes: ['retry', 'retry'],
      closeRequests: ['500000'],
      opened: [RESERVE.toString()],
    });
  });

  it.each([
    { how: 'found it closed on-chain', target: 500_000n, status: 2 },
    { how: 'could not sign what the seller asks for', target: 600_000n, status: 1 },
  ])('joins the channel a parallel 402 opened when that one $how before the close was answered', async ({ target, status }) => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const ask = (amount: bigint) => outcomeOf(negotiator.handle402(catchUp402(channelId, amount, 400_000n), PEER, seller.conn, REQUEST));
    expect(await ask(500_000n)).toBe('retry');
    seller.idle = true;
    seller.served = 500_000n;
    let answer!: () => void;
    seller.closesAnswered = new Promise((resolve) => { answer = resolve; });
    const reservesBefore = seller.reserveAuths().length;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    const closing = ask(500_000n);
    await vi.waitFor(() => expect(seller.closeRequests()).toHaveLength(1));

    // The replacement's reserve is not on-chain yet.
    const missing = { ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 };
    channels.getSession.mockImplementation(async (id: string) => id === channelId ? { ...chainInfo(RESERVE), status } : missing);
    const parallel = await ask(target);
    answer();

    expect({ closing: await closing, parallel, opened: seller.reserveAuths().slice(reservesBefore) }).toEqual({
      closing: 'retry',
      parallel: 'retry',
      opened: [RESERVE.toString()],
    });
  });

  it.each([
    { opened: true, late: 'retry' },
    { opened: false, late: 'return 402' },
  ])('answers a low balance read after a shared close with $late (replacement opened: $opened)', async ({ opened, late }) => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const ask = () => outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
    expect(await ask()).toBe('retry');
    seller.idle = true;
    seller.served = 500_000n;
    const reservesBefore = seller.reserveAuths().length;
    // The second read comes from a node a block behind: the closed channel's reserve is not back yet.
    const low = { available: 500_000n, reserved: RESERVE, lastActivityAt: 0n };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    if (!opened) getBuyerBalance.mockResolvedValueOnce(low);
    else getBuyerBalance.mockResolvedValueOnce({ ...low, available: RESERVE });
    getBuyerBalance.mockImplementationOnce(async () => { await held; return low; });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);

    const [first, second] = [ask(), ask()];
    const firstOutcome = await first;
    release();

    expect({ first: firstOutcome, second: await second, opened: seller.reserveAuths().slice(reservesBefore) }).toEqual({
      first: late,
      second: late,
      opened: opened ? [RESERVE.toString()] : [],
    });
  });

  it('waits for a channel still being opened that the terms of its 402 name', async () => {
    const seller = sellerConnection();
    negotiator.getOrCreatePaymentMux(SELLER, seller.conn);
    const waiting = outcomeOf(negotiator.handle402(termsToFollow402(), PEER, seller.conn, REQUEST));
    const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, seller.conn, REQUEST));
    await vi.waitFor(() => expect(seller.reserveAuths()).toHaveLength(1));
    const opened = manager.getActiveSession(SELLER)!.sessionId;
    sendTerms(opened, 0n, 0n);
    expect(await Promise.race([waiting, new Promise((resolve) => setImmediate(() => resolve('still waiting')))])).toBe('still waiting');
    await manager.handleAuthAck(SELLER, { channelId: opened });

    expect({ outcomes: await Promise.all([opener, waiting]), reserves: seller.reserveAuths().length }).toEqual({ outcomes: ['retry', 'retry'], reserves: 1 });
  });

  it('leaves no terms behind for the next 402 when it joins a channel a parallel request opened', async () => {
    const seller = sellerConnection();
    seller.idle = true;
    let release!: () => void;
    getBuyerBalance.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ available: RESERVE, reserved: 0n, lastActivityAt: 0n }); }));
    const ask = () => outcomeOf(negotiator.handle402(missingSession402(), PEER, seller.conn, REQUEST));
    const late = ask();
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(await ask()).toBe('retry');
    release();
    expect(await late).toBe('retry');
    const channelId = manager.getActiveSession(SELLER)!.sessionId;
    deposit = RESERVE;

    const next = outcomeOf(negotiator.handle402(termsToFollow402(), PEER, seller.conn, REQUEST, 32));
    sendTerms(channelId, 300_000n, 0n);

    expect({ next: await next, signed: seller.spendingAuths().at(-1) }).toEqual({ next: 'retry', signed: '300000' });
  });

  it('resends after the seller declines a close asked for outside a recovery, and asks for no second one', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const ask = () => outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
    expect(await ask()).toBe('retry');
    const resentBefore = seller.spendingAuths().length;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 10_000);
    let answer!: () => void;
    seller.closesAnswered = new Promise((resolve) => { answer = resolve; });
    const close = negotiator.requestChannelClose(SELLER, seller.conn);
    await vi.waitFor(() => expect(seller.closeRequests()).toHaveLength(1));

    const waiting = ask();
    await new Promise((resolve) => setImmediate(resolve));
    answer();
    expect((await close).status).toBe('rejected');
    const waited = await waiting;
    clock.mockReturnValue(now + 12_000);

    expect({ waited, next: await ask(), resent: seller.spendingAuths().slice(resentBefore), closeRequests: seller.closeRequests().length }).toEqual({
      waited: 'retry',
      next: 'retry',
      resent: ['500000'],
      closeRequests: 1,
    });
  });

  it('keeps the channel a parallel 402 opened when this one\'s read of the old channel fails', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const ask = () => outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
    expect(await ask()).toBe('retry');
    seller.idle = true;
    seller.served = 500_000n;
    const reservesBefore = seller.reserveAuths().length;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);

    let fail!: () => void;
    channels.getSession.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('RPC timed out')); }));
    const late = ask();
    expect(await ask()).toBe('retry');
    const replacement = manager.getActiveSession(SELLER)!.sessionId;
    // The replacement's reserve is not on-chain yet for this buyer's RPC.
    channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
    fail();

    expect({ late: await late, live: manager.getActiveSession(SELLER)?.sessionId, opened: seller.reserveAuths().slice(reservesBefore) }).toEqual({
      late: 'retry',
      live: replacement,
      opened: [RESERVE.toString()],
    });
    expect(replacement).not.toBe(channelId);
  });

  it.each([
    { by: 'a 402 that names no channel', join: (seller: SellerConnection) => outcomeOf(negotiator.handle402(missingSession402(), PEER, seller.conn, REQUEST)) },
    { by: 'the check before a request', join: (seller: SellerConnection) => outcomeOfClose(negotiator.recoverPendingReserveBeforeRequest(PEER, seller.conn)) },
  ])('shares a failed opening with $by, instead of a success', async ({ join }) => {
    const seller = sellerConnection();
    channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
    const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, seller.conn, REQUEST));
    await vi.waitFor(() => expect(seller.reserveAuths()).toHaveLength(1));
    const joined = join(seller);
    // The seller's reserve transaction fails.
    vi.spyOn(manager, 'isLockRejected').mockReturnValue(true);

    expect({ opener: await opener, joined: await joined, reserves: seller.reserveAuths().length }).toEqual({
      opener: expect.stringContaining('Lock rejected by seller'),
      joined: expect.stringContaining('Lock rejected by seller'),
      reserves: 1,
    });
  });

  it.each([
    { by: 'a 402 that names no channel', join: (seller: SellerConnection) => outcomeOf(negotiator.handle402(missingSession402(), PEER, seller.conn, REQUEST)) },
    { by: 'the check before a request', join: (seller: SellerConnection) => negotiator.recoverPendingReserveBeforeRequest(PEER, seller.conn).then(() => 'retry') },
  ])('joins a channel still being opened: $by', async ({ join }) => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const reservesBefore = seller.reserveAuths().length;
    const missing = { ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 };
    channels.getSession.mockImplementation(async (id: string) => id === channelId ? { ...chainInfo(RESERVE), status: 2 } : missing);
    const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, seller.conn, REQUEST));
    await vi.waitFor(() => expect(seller.reserveAuths()).toHaveLength(reservesBefore + 1));
    const opened = manager.getActiveSession(SELLER)!.sessionId;
    // The new reserve takes all the buyer has. It lands right after a read that does not show it yet.
    getBuyerBalance.mockResolvedValue({ available: 0n, reserved: RESERVE, lastActivityAt: 0n });
    const parallel = join(seller);
    await new Promise((resolve) => setImmediate(resolve));

    expect({ opened, status: store.getChannel(opened)?.status }).toEqual({ opened: expect.not.stringMatching(channelId), status: CHANNEL_STATUS.ACTIVE });
    await manager.handleAuthAck(SELLER, { channelId: opened });
    expect({ outcomes: await Promise.all([opener, parallel]), live: manager.getActiveSession(SELLER)?.sessionId, reserves: seller.reserveAuths().length - reservesBefore }).toEqual({
      outcomes: ['retry', 'retry'],
      live: opened,
      reserves: 1,
    });
  });

  it.each([
    { read: 'only lags', lags: true, sent: [402, 200], closeRequests: [] },
    { read: 'shows a rolled-back top-up', lags: false, sent: [402, 402, 200], closeRequests: ['1000000'] },
  ])('serves the request, and closes at the deposit only if the seller refuses the resend, when a read below the signed amount $read', async ({ lags, sent: expected, closeRequests }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 0n);
    await topUp(seller, true);
    await sign(1_500_000n, seller);
    seller.idle = true;
    seller.served = 950_000n;
    const resentBefore = seller.spendingAuths().length;
    if (lags) nextReadLags(RESERVE);
    else deposit = RESERVE;
    const sent: number[] = [];
    const mux = {
      activeRequestCount: () => 0,
      cancelProxyRequest: vi.fn(),
      sendProxyRequest: (req: SerializedHttpRequest, onResponse: (response: SerializedHttpResponse, meta: { streamingStart: boolean }) => void) => {
        // The seller serves once the resend fits its deposit, or on a new channel.
        const serves = manager.getActiveSession(SELLER)?.sessionId !== channelId || (deposit > RESERVE && seller.spendingAuths().length > resentBefore);
        sent.push(serves ? 200 : 402);
        const answer = serves ? billableResponse() : catchUp402(channelId, 950_000n, 900_000n);
        setTimeout(() => onResponse({ ...answer, requestId: req.requestId }, { streamingStart: false }), 50);
      },
    };
    const handler = new BuyerRequestHandler({}, {
      localPeerId: identity.peerId,
      negotiator,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => seller.conn,
      getMux: () => mux,
      getVerificationMux: () => ({}),
      registerPaymentMux: () => undefined,
    } as never);
    const response = handler.sendRequest(PEER, REQUEST);
    await vi.advanceTimersByTimeAsync(1_000);

    expect({ status: (await response).statusCode, sent, closeRequests: seller.closeRequests() }).toEqual({ status: 200, sent: expected, closeRequests });
  });

  it('keeps a channel whose reserve lands between the channel read and the balance read', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const reservesBefore = seller.reserveAuths().length;
    // The first read does not show the new channel yet. Its reserve took all the buyer has.
    channels.getSession.mockResolvedValueOnce({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
    getBuyerBalance.mockResolvedValue({ available: 0n, reserved: RESERVE, lastActivityAt: 0n });

    const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));

    expect({ outcome, status: store.getChannel(channelId)?.status, resent: seller.spendingAuths().slice(-1), opened: seller.reserveAuths().length - reservesBefore }).toEqual({
      outcome: 'retry',
      status: CHANNEL_STATUS.ACTIVE,
      resent: ['500000'],
      opened: 0,
    });
  });

  it('leaves a response on the new channel unpaid by a close asked for the old one', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST))).toBe('retry');
    let release!: () => void;
    vi.spyOn(manager, 'handleNeedAuth').mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    void negotiator.getPaymentMux(SELLER)!.handleFrame({ type: MessageType.NeedAuth, messageId: 0, payload: NEED_AUTH });
    const close = outcomeOfClose(negotiator.requestChannelClose(SELLER, seller.conn));
    manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED);
    await openChannel(seller, 0n);
    negotiator.estimateCostFromResponse(PEER, billableResponse());
    const sentBefore = seller.spendingAuths().length;
    release();

    expect({ close: await close, sent: seller.spendingAuths().length - sentBefore, closeRequests: seller.closeRequests() }).toEqual({
      close: expect.stringContaining('was retired before it could be closed'),
      sent: 0,
      closeRequests: [],
    });
    // The new channel pays for it.
    await negotiator.sendPostResponseAuthTo(SELLER, seller.conn);
    expect(seller.spendingAuths()).toHaveLength(sentBefore + 1);
  });

  it('checks every channel stored at the same time before it opens a new one', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    seller.idle = true;
    const other = '0x' + 'a2'.repeat(32);
    store.upsertChannel({ ...store.getChannel(channelId)!, sessionId: other });
    const reservesBefore = seller.reserveAuths().length;
    channels.getSession.mockImplementation(async () => ({ ...chainInfo(RESERVE), status: 2 }));

    const live = manager.getActiveSession(SELLER)!.sessionId;
    const outcome = await outcomeOf(negotiator.handle402(catchUp402(live, 500_000n, 400_000n), PEER, seller.conn, REQUEST));

    expect({ outcome, old: [channelId, other].map((id) => store.getChannel(id)?.status), opened: seller.reserveAuths().slice(reservesBefore) }).toEqual({
      outcome: 'retry',
      old: [CHANNEL_STATUS.SETTLED, CHANNEL_STATUS.SETTLED],
      opened: [RESERVE.toString()],
    });
  });

  it.each([
    { clock: 'running', shift: 0 },
    { clock: 'set back before it opened', shift: -60_000 },
  ])('keeps the channel a parallel 402 opened while this one checked the old channel again, with the clock $clock', async ({ shift }) => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    seller.idle = true;
    const reservesBefore = seller.reserveAuths().length;
    const ask = () => outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
    // The old channel's reserve is released, and the replacement's is not on-chain yet.
    getBuyerBalance.mockResolvedValue({ available: 10n ** 12n, reserved: 0n, lastActivityAt: 0n });
    channels.getSession.mockRejectedValueOnce(new Error('RPC timed out'));
    const fallback = holdNextRead();
    const now = Date.now() + 10_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const late = ask();
    await fallback.started;
    clock.mockReturnValue(now + shift);
    channels.getSession.mockImplementation(async (id: string) => id === channelId ? { ...chainInfo(RESERVE), status: 2 } : { ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
    expect(await ask()).toBe('retry');
    const replacement = manager.getActiveSession(SELLER)!.sessionId;
    fallback.release();

    expect({ late: await late, live: manager.getActiveSession(SELLER)?.sessionId, opened: seller.reserveAuths().slice(reservesBefore) }).toEqual({
      late: 'retry',
      live: replacement,
      opened: [RESERVE.toString()],
    });
    expect(replacement).not.toBe(channelId);
  });

  it('resends once for the requests that waited for a close the seller declined, and asks for no other', async () => {
    const seller = sellerConnection();
    const channelId = await openChannel(seller, 500_000n);
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const ask = () => outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
    expect(await ask()).toBe('retry');
    const sentBefore = seller.spendingAuths().length;
    clock.mockReturnValue(start + 10_000);

    // The seller is still serving another request, so it declines the close.
    const outcomes = await Promise.all([ask(), ask(), ask()]);
    clock.mockReturnValue(start + 16_000);
    const next = await ask();

    expect({ outcomes, next, resent: seller.spendingAuths().slice(sentBefore), closeRequests: seller.closeRequests() }).toEqual({
      outcomes: ['return existing_channel_still_active', 'retry', 'retry'],
      next: 'retry',
      resent: ['500000'],
      closeRequests: ['500000'],
    });
  });

  describe('after the connection to the seller drops', () => {
    it('resends on the new connection what it resent on the dropped one, instead of closing the channel', async () => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 500_000n);
      expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST))).toBe('retry');
      expect(before.spendingAuths().at(-1)).toBe('500000');

      // The seller restarts: the connection drops and a new one opens some seconds later.
      before.drop();
      const after = sellerConnection();
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
      const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, after.conn, REQUEST));

      expect({ outcome, closeRequests: after.closeRequests(), resent: after.spendingAuths() }).toEqual({
        outcome: 'retry',
        closeRequests: [],
        resent: ['500000'],
      });
    });

    it.each([
      { by: 'a 402 that names no channel', ask: (seller: SellerConnection) => outcomeOf(negotiator.handle402(missingSession402(), PEER, seller.conn, REQUEST)) },
      { by: 'a 402 for the old channel', ask: (seller: SellerConnection, old: string) => outcomeOf(negotiator.handle402(catchUp402(old, 500_000n, 400_000n), PEER, seller.conn, REQUEST)) },
      { by: 'the check before a request', ask: (seller: SellerConnection) => negotiator.recoverPendingReserveBeforeRequest(PEER, seller.conn).then(() => 'retry') },
    ])('opens the channel over the new connection when the one it was sent on drops: $by', async ({ ask }) => {
      const before = sellerConnection();
      const old = await openChannel(before, 500_000n);
      const missing = { ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 };
      channels.getSession.mockImplementation(async (id: string) => id === old ? { ...chainInfo(RESERVE), status: 2 } : missing);
      const reservesBefore = before.reserveAuths().length;
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(reservesBefore + 1));
      const opened = manager.getActiveSession(SELLER)!.sessionId;

      const after = sellerConnection();
      after.idle = true;
      negotiator.getOrCreatePaymentMux(SELLER, after.conn);
      const joined = ask(after, old);
      before.drop(false);

      expect({ opener: await opener, joined: await joined, reserves: after.reserveAuths().length, live: manager.getActiveSession(SELLER)?.sessionId }).toEqual({
        opener: `error Connection to ${SELLER} failed before the seller confirmed the channel`,
        joined: 'retry',
        reserves: 1,
        live: opened,
      });
    });

    it('ends a close that waits on the dropped connection once a new one carries payments', async () => {
      const before = sellerConnection();
      await openChannel(before, 500_000n);
      before.answerCloses = false;
      const close = outcomeOfClose(negotiator.requestChannelClose(SELLER, before.conn));
      await vi.waitFor(() => expect(before.closeRequests()).toHaveLength(1));
      before.drop(false);
      negotiator.getOrCreatePaymentMux(SELLER, sellerConnection().conn);

      expect(await close).toContain('disconnected before answering the channel close request');
    });

    it('sets up no payment mux on the dropped connection for a close it fails', async () => {
      const seller = sellerConnection();
      await openChannel(seller, 500_000n);
      vi.spyOn(negotiator, 'sendPostResponseAuthTo').mockImplementationOnce(async () => seller.drop());

      expect(await outcomeOfClose(negotiator.requestChannelClose(SELLER, seller.conn))).toBe(`Connection to ${SELLER} failed before the channel close request was sent`);
      expect(negotiator.getPaymentMux(SELLER)).toBeFalsy();
    });

    it('keeps an open channel when its connection drops during the last read before the channel is given up', async () => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 500_000n);
      channels.getSession.mockRejectedValue(new Error('RPC timed out'));
      // A lagging node: the channel's reserve is not in it yet.
      let release!: () => void;
      getBuyerBalance.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ available: RESERVE, reserved: 0n, lastActivityAt: 0n }); }));
      const late = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
      await vi.waitFor(() => expect(release).toBeDefined());
      seller.drop();
      release();

      expect({ late: await late, status: store.getChannel(channelId)?.status }).toEqual({
        late: `error Connection to ${SELLER} failed during request ${REQUEST.requestId}`,
        status: CHANNEL_STATUS.ACTIVE,
      });
    });

    it.each([
      { opener: 'another connection', acknowledged: false, available: 0n },
      { opener: 'another connection', acknowledged: false, available: RESERVE },
      { opener: 'another connection', acknowledged: true, available: 0n },
      { opener: 'another connection', acknowledged: true, available: RESERVE },
      { opener: 'its own connection', acknowledged: false, available: 0n },
    ])('leaves a channel that $opener opened during its balance read to the next request, once that connection dropped (acknowledged: $acknowledged, available: $available)', async ({ opener, acknowledged, available }) => {
      const [before, after] = [sellerConnection(), sellerConnection()];
      before.idle = acknowledged;
      channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
      const balance = { available, reserved: RESERVE, lastActivityAt: 0n };
      let release!: () => void;
      getBuyerBalance.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(balance); }));
      const late = outcomeOf(negotiator.handle402(missingSession402(), PEER, opener === 'its own connection' ? before.conn : after.conn, REQUEST));
      await vi.waitFor(() => expect(release).toBeDefined());
      const opening = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
      const opened = manager.getActiveSession(SELLER)!.sessionId;
      if (acknowledged) await opening;
      before.drop();
      await opening;
      // Its reserve landed and is locked, but the channel reads don't show it yet.
      getBuyerBalance.mockResolvedValue(balance);
      release();

      const active = () => store.getActiveChannelsByBuyer(CHANNEL_ROLE.BUYER, identity.wallet.address).map((channel) => channel.sessionId);
      expect({ late: await late, active: active(), sent: [...after.reserveAuths(), ...after.spendingAuths()] }).toEqual({ late: 'return existing_channel_still_active', active: [opened], sent: [] });

      // Once the reads catch up, the next request goes on with that channel.
      deposit = RESERVE;
      channels.getSession.mockImplementation(async () => chainInfo(deposit));
      const next = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      await vi.waitFor(() => expect(after.spendingAuths()).toHaveLength(1));
      await manager.handleAuthAck(SELLER, { channelId: opened });
      expect({ next: await next, active: active() }).toEqual({ next: 'retry', active: [opened] });
    });

    it('leaves a channel that was stored while it waited for its opening to the next request, once that connection dropped', async () => {
      const [before, after] = [sellerConnection(), sellerConnection()];
      channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
      const authorize = manager.authorizeSpending.bind(manager);
      let start!: () => void;
      const started = new Promise<void>((resolve) => { start = resolve; });
      vi.spyOn(manager, 'authorizeSpending').mockImplementationOnce(async (...args) => { await started; return authorize(...args); });
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(manager.authorizeSpending).toHaveBeenCalled());
      const waiting = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      start();
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
      const opened = manager.getActiveSession(SELLER)!.sessionId;
      // Its reserve landed and took the whole balance, but the channel reads don't show it yet.
      getBuyerBalance.mockResolvedValue({ available: 0n, reserved: RESERVE, lastActivityAt: 0n });
      before.drop();
      await opener;

      expect({ waiting: await waiting, live: manager.getActiveSession(SELLER)?.sessionId, sent: after.reserveAuths() }).toEqual({
        waiting: 'return existing_channel_still_active',
        live: opened,
        sent: [],
      });
    });

    it('opens no second channel for a request that was about to open one itself when another connection\'s opening started', async () => {
      const [before, after] = [sellerConnection(), sellerConnection()];
      after.idle = true;
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      const late = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
      const opened = manager.getActiveSession(SELLER)!.sessionId;
      deposit = RESERVE;
      before.drop();
      await opener;

      const active = () => store.getActiveChannelsByBuyer(CHANNEL_ROLE.BUYER, identity.wallet.address).map((channel) => channel.sessionId);
      expect({ late: await late, active: active(), sent: after.reserveAuths() }).toEqual({ late: 'return existing_channel_still_active', active: [opened], sent: [] });

      const next = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      await vi.waitFor(() => expect(after.spendingAuths()).toHaveLength(1));
      await manager.handleAuthAck(SELLER, { channelId: opened });
      expect({ next: await next, active: active() }).toEqual({ next: 'retry', active: [opened] });
    });

    it('recovers the channel for a request that waited behind one that opened none', async () => {
      const [before, after] = [sellerConnection(), sellerConnection()];
      after.idle = true;
      channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      const late = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
      const opened = manager.getActiveSession(SELLER)!.sessionId;
      // The reserve landed, so the seller's 402 names the channel, but the buyer's reads don't show it yet.
      const third = outcomeOf(negotiator.handle402(catchUp402(opened, 0n, 0n), PEER, after.conn, REQUEST));
      await new Promise((resolve) => setImmediate(resolve));
      before.drop();
      await opener;

      expect({ late: await late, third: await third, active: store.getActiveChannelsByBuyer(CHANNEL_ROLE.BUYER, identity.wallet.address).map((channel) => channel.sessionId), sent: after.reserveAuths().length }).toEqual({
        late: 'return existing_channel_still_active',
        third: 'retry',
        active: [opened],
        sent: 1,
      });
    });

    describe('and another request replays the opening reserve', () => {
      const missing = { ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 };
      const recoverers = [
        { by: 'a 402', recover: (conn: SellerConnection['conn']) => outcomeOf(negotiator.handle402(missingSession402(), PEER, conn, REQUEST)) },
        { by: 'the check before a request', recover: (conn: SellerConnection['conn']) => negotiator.recoverPendingReserveBeforeRequest(PEER, conn).then(() => 'retry') },
      ];

      /** A channel whose opening reserve was sent on a connection that dropped, and the connection after it. */
      async function unconfirmed(): Promise<{ after: SellerConnection; opened: string }> {
        const [before, after] = [sellerConnection(), sellerConnection()];
        channels.getSession.mockResolvedValue(missing);
        const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
        await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
        before.drop();
        await opener;
        return { after, opened: manager.getActiveSession(SELLER)!.sessionId };
      }

      it.each(recoverers.flatMap((row) => ['channel', 'balance'].map((held) => ({ ...row, held }))))('keeps the channel $by replays while a request whose recovery failed waits for its $held read', async ({ recover, held }) => {
        const { after, opened } = await unconfirmed();
        let release!: () => void;
        const old = <T,>(value: T) => () => new Promise<T>((resolve) => { release = () => resolve(value); });
        channels.getSession.mockRejectedValueOnce(new Error('RPC timed out'));
        if (held === 'channel') channels.getSession.mockImplementationOnce(old(missing));
        else {
          channels.getSession.mockRejectedValueOnce(new Error('RPC timed out'));
          getBuyerBalance.mockImplementationOnce(old({ available: 10n ** 12n, reserved: 0n, lastActivityAt: 0n }));
        }
        const failed = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
        await vi.waitFor(() => expect(release).toBeDefined());
        const replaying = recover(after.conn);
        await vi.waitFor(() => expect(after.reserveAuths()).toHaveLength(1));
        release();

        const outcome = await Promise.race([failed, new Promise((resolve) => setTimeout(() => resolve('opening another channel'), 300))]);
        expect({ outcome, live: manager.getActiveSession(SELLER)?.sessionId }).toEqual({ outcome: 'return existing_channel_still_active', live: opened });
        await manager.handleAuthAck(SELLER, { channelId: opened });
        expect(await replaying).toBe('retry');
      });

      it.each(recoverers)('replays it once, and keeps the channel, when $by starts during the balance read of the check before a request', async ({ recover }) => {
        const { after, opened } = await unconfirmed();
        let release!: () => void;
        // A reserve another request replayed meanwhile would be what this balance misses.
        getBuyerBalance.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ available: after.reserveAuths().length > 0 ? 0n : RESERVE, reserved: 0n, lastActivityAt: 0n }); }));
        const first = recoverers[1]!.recover(after.conn);
        await vi.waitFor(() => expect(release).toBeDefined());
        const second = recover(after.conn);
        await new Promise((resolve) => setTimeout(resolve, 20));
        release();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect({ live: manager.getActiveSession(SELLER)?.sessionId, sent: after.reserveAuths().length }).toEqual({ live: opened, sent: 1 });
        await manager.handleAuthAck(SELLER, { channelId: opened });
        expect(await Promise.all([first, second])).toEqual(['retry', 'retry']);
      });
    });

    it('replays an opening reserve once for parallel requests, and keeps it confirmed', async () => {
      const before = sellerConnection();
      channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
      const opened = manager.getActiveSession(SELLER)!.sessionId;
      const after = sellerConnection();
      after.idle = true;
      negotiator.getOrCreatePaymentMux(SELLER, after.conn);
      const ask = () => outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      const waiting = [ask(), ask()];
      before.drop(false);
      await opener;

      expect({ outcomes: await Promise.all(waiting), sent: after.reserveAuths().length, confirmed: store.getChannel(opened)?.confirmedReserveAmount, live: manager.getActiveSession(SELLER)?.sessionId }).toEqual({
        outcomes: ['retry', 'retry'],
        sent: 1,
        confirmed: RESERVE.toString(),
        live: opened,
      });
    });

    it('answers insufficient deposits to the next request when the reserve of the opening it waited for never landed', async () => {
      const [before, after] = [sellerConnection(), sellerConnection()];
      channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
      let release!: () => void;
      getBuyerBalance.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ available: 0n, reserved: 0n, lastActivityAt: 0n }); }));
      const waiting = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      await vi.waitFor(() => expect(release).toBeDefined());
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
      getBuyerBalance.mockResolvedValue({ available: 0n, reserved: 0n, lastActivityAt: 0n });
      release();
      await new Promise((resolve) => setImmediate(resolve));
      before.drop(false);
      await opener;

      expect({ waiting: await waiting, sent: after.reserveAuths() }).toEqual({ waiting: 'return existing_channel_still_active', sent: [] });
      expect({ next: await outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST)), sent: after.reserveAuths(), live: manager.getActiveSession(SELLER) }).toEqual({ next: 'return 402', sent: [], live: null });
    });

    it('opens nothing over a third connection when its own drops while it waits for an opening', async () => {
      const [first, second, third] = [sellerConnection(), sellerConnection(), sellerConnection()];
      let release!: () => void;
      getBuyerBalance.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ available: RESERVE, reserved: 0n, lastActivityAt: 0n }); }));
      const waiting = outcomeOf(negotiator.handle402(missingSession402(), PEER, second.conn, REQUEST));
      await vi.waitFor(() => expect(release).toBeDefined());
      let fail!: () => void;
      vi.spyOn(manager, 'authorizeSpending').mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('Cannot send in state failed')); }));
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, first.conn, REQUEST));
      await vi.waitFor(() => expect(fail).toBeDefined());
      release();
      await new Promise((resolve) => setImmediate(resolve));
      first.drop(false);
      second.drop(false);
      negotiator.getOrCreatePaymentMux(SELLER, third.conn);
      fail();
      await opener;

      expect({ waiting: await waiting, sent: third.reserveAuths() }).toEqual({ waiting: `error Connection to ${SELLER} failed during request ${REQUEST.requestId}`, sent: [] });
    });

    describe('and its opening reserve landed without an answer', () => {
      /** The channel is on-chain, but the buyer never heard so: its next recovery finds out. */
      async function landedUnconfirmed(): Promise<{ after: SellerConnection; opened: string; release: () => void }> {
        const before = sellerConnection();
        const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
        await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
        before.drop();
        await opener;
        const after = sellerConnection();
        negotiator.getOrCreatePaymentMux(SELLER, after.conn);
        deposit = RESERVE;
        let release!: () => void;
        channels.getSession.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(chainInfo(deposit)); }));
        return { after, opened: manager.getActiveSession(SELLER)!.sessionId, release: () => release() };
      }

      it('signs what a catch-up asks for that waited for another request to confirm the channel', async () => {
        const { after, opened, release } = await landedUnconfirmed();
        const first = negotiator.recoverPendingReserveBeforeRequest(PEER, after.conn);
        const catchUp = outcomeOf(negotiator.handle402(catchUp402(opened, 50_000n, 0n), PEER, after.conn, REQUEST));
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await first;

        expect({ catchUp: await catchUp, signed: after.spendingAuths().at(-1) }).toEqual({ catchUp: 'retry', signed: '50000' });
      });

      it('waits for the seller to acknowledge the channel when only the chain confirmed it to another request', async () => {
        const { after, opened, release } = await landedUnconfirmed();
        const first = negotiator.recoverPendingReserveBeforeRequest(PEER, after.conn);
        let done = false;
        const missing = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST)).finally(() => { done = true; });
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await first;
        await vi.waitFor(() => expect(after.spendingAuths().length).toBeGreaterThan(1));
        expect(done).toBe(false);
        await manager.handleAuthAck(SELLER, { channelId: opened });

        expect(await missing).toBe('retry');
      });

      it('waits for that acknowledgement also behind a second request that found nothing left to confirm', async () => {
        const { after, opened, release } = await landedUnconfirmed();
        const before = [1, 2].map(() => negotiator.recoverPendingReserveBeforeRequest(PEER, after.conn));
        let done = false;
        await new Promise((resolve) => setImmediate(resolve));
        const missing = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST)).finally(() => { done = true; });
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await Promise.all(before);
        await vi.waitFor(() => expect(after.spendingAuths().length).toBeGreaterThan(1));
        expect(done).toBe(false);
        await manager.handleAuthAck(SELLER, { channelId: opened });

        expect(await missing).toBe('retry');
      });

      it('goes on when the channel is retired while another request recovers it', async () => {
        const { after, release } = await landedUnconfirmed();
        after.idle = true;
        const first = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
        await new Promise((resolve) => setImmediate(resolve));
        const waiting = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
        manager.retireSession(SELLER, CHANNEL_STATUS.GHOST);
        release();

        expect({ outcomes: await Promise.all([first, waiting]), opened: after.reserveAuths().length }).toEqual({ outcomes: ['retry', 'retry'], opened: 1 });
      });
    });

    it('sends its own authorization when the seller confirmed the channel on a connection that is not seen as down yet', async () => {
      const [before, after] = [sellerConnection(), sellerConnection()];
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
      const opened = manager.getActiveSession(SELLER)!.sessionId;
      deposit = RESERVE;
      const waiting = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      await manager.handleAuthAck(SELLER, { channelId: opened });
      expect(await opener).toBe('retry');
      await vi.waitFor(() => expect(after.spendingAuths()).toHaveLength(1));
      await manager.handleAuthAck(SELLER, { channelId: opened });

      expect(await waiting).toBe('retry');
    });

    it.each([
      { balance: 'misses it too', available: 0n, reserved: 0n },
      { balance: 'shows it', available: 0n, reserved: RESERVE },
      { balance: 'covers another one', available: RESERVE, reserved: RESERVE },
    ])('neither replays nor drops a recently used channel with a confirmed reserve that the chain reads miss, when the balance $balance', async ({ available, reserved }) => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 0n);
      before.drop();
      channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
      getBuyerBalance.mockResolvedValue({ available, reserved, lastActivityAt: 0n });
      const after = sellerConnection();

      expect({ outcome: await outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST)), live: manager.getActiveSession(SELLER)?.sessionId, replayed: after.reserveAuths() }).toEqual({
        outcome: 'return existing_channel_still_active',
        live: channelId,
        replayed: [],
      });
    });

    it.each([
      { when: 'at once when the buyer restarts on another channels contract', contract: '0x' + 'ab'.repeat(20), idleMs: 0 },
      { when: 'when it was not used for a while', contract: undefined, idleMs: 11 * 60_000 },
    ])('replays the reserve of a confirmed channel that the chain reads miss $when', async ({ contract, idleMs }) => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 0n);
      before.drop();
      channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
      startBuyer(contract);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + idleMs);
      const after = sellerConnection();
      after.idle = true;

      expect(await outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST))).toBe('retry');
      expect({ live: manager.getActiveSession(SELLER)?.sessionId, replayed: after.reserveAuths().length }).toEqual({ live: channelId, replayed: 1 });
    });

    it('sends its own authorization when the seller confirmed the channel just before the connection dropped', async () => {
      const before = sellerConnection();
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(before.reserveAuths()).toHaveLength(1));
      const opened = manager.getActiveSession(SELLER)!.sessionId;
      deposit = RESERVE;
      const after = sellerConnection();
      negotiator.getOrCreatePaymentMux(SELLER, after.conn);
      const waiting = outcomeOf(negotiator.handle402(missingSession402(), PEER, after.conn, REQUEST));
      await manager.handleAuthAck(SELLER, { channelId: opened });
      before.drop(false);
      expect(await opener).toBe('retry');
      await vi.waitFor(() => expect(after.spendingAuths()).toHaveLength(1));
      await manager.handleAuthAck(SELLER, { channelId: opened });

      expect(await waiting).toBe('retry');
    });

    it.each([
      { held: 'balance', dropped: 'after the reserve was sent', signed: true, outcome: 'return existing_channel_still_active' },
      { held: 'balance', dropped: 'before the reserve was signed', signed: false, outcome: 'retry' },
      { held: 'channel', dropped: 'after the reserve was sent', signed: true, outcome: 'return existing_channel_still_active' },
    ])('opens a channel of its own only if a parallel opening signed nothing, when that started during its $held read and its connection dropped $dropped', async ({ held, signed, outcome }) => {
      const before = sellerConnection();
      const old = held === 'channel' ? await openChannel(before, 500_000n) : null;
      const missing = { ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 };
      channels.getSession.mockImplementation(async (id: string) => id === old ? { ...chainInfo(RESERVE), status: 2 } : missing);
      const reservesBefore = before.reserveAuths().length;
      const after = sellerConnection();
      after.idle = true;
      const read = held === 'channel' ? channels.getSession : getBuyerBalance;
      const answer = await read(old);
      let release!: () => void;
      read.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(answer); }));
      const late = outcomeOf(negotiator.handle402(old ? catchUp402(old, 500_000n, 400_000n) : missingSession402(), PEER, after.conn, REQUEST));
      await vi.waitFor(() => expect(release).toBeDefined());

      let fail!: () => void;
      const authorize = vi.spyOn(manager, 'authorizeSpending');
      if (!signed) authorize.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('Cannot send in state failed')); }));
      const opener = outcomeOf(negotiator.handle402(missingSession402(), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(signed ? before.reserveAuths().length - reservesBefore : authorize.mock.calls.length).toBe(1));
      release();
      await new Promise((resolve) => setImmediate(resolve));
      negotiator.getOrCreatePaymentMux(SELLER, after.conn);
      before.drop(false);
      if (!signed) fail();

      expect({ opener: await opener, late: await late, reserves: after.reserveAuths().length }).toEqual({
        opener: signed ? `error Connection to ${SELLER} failed before the seller confirmed the channel` : 'error Cannot send in state failed',
        late: outcome,
        reserves: signed ? 0 : 1,
      });
    });

    it('does not count a resend that could not be sent on the dropped connection', async () => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 500_000n);
      // The connection drops as the buyer starts to resend for this 402.
      const resend = manager.resendCurrentSpendingAuth.bind(manager);
      vi.spyOn(manager, 'resendCurrentSpendingAuth').mockImplementationOnce((...args) => {
        before.drop();
        return resend(...args);
      });
      const cutOff = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST));
      expect(await cutOff).toBe('error Cannot send in state failed');

      const after = sellerConnection();
      const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, after.conn, REQUEST));

      expect({ outcome, resent: after.spendingAuths() }).toEqual({ outcome: 'retry', resent: ['500000'] });
    });

    it('fails the attempt when the connection drops before the seller answers a close, instead of reporting the channel stuck', async () => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 500_000n);
      expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST))).toBe('retry');
      // The seller asks for the same amount after the resend had time to land: the buyer asks it to close.
      seller.answerCloses = false;
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
      const closing = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST));
      await vi.waitFor(() => expect(seller.closeRequests()).toHaveLength(1));

      // The seller goes down before it answers.
      seller.drop();

      expect(await closing).toBe(`error Connection to ${SELLER} failed during request ${REQUEST.requestId}`);
      expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.ACTIVE);
    });

    it('sends no authorization over a new connection for a 402 from the dropped one', async () => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 500_000n);
      const read = holdNextRead();
      const late = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST));
      await read.started;
      before.drop();
      const after = sellerConnection();
      after.answerCloses = false;
      void negotiator.requestChannelClose(SELLER, after.conn).catch(() => undefined);
      await vi.waitFor(() => expect(after.closeRequests()).toHaveLength(1));
      read.release();

      expect({ late: await late, resent: after.spendingAuths() }).toEqual({
        late: `error Connection to ${SELLER} failed during request ${REQUEST.requestId}`,
        resent: [],
      });
    });

    it.each(['channel', 'balance'])('replays no opening reserve over a new connection when the %s read ends after the drop', async (held) => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 500_000n);
      channels.getSession.mockResolvedValue({ ...chainInfo(0n), buyer: ZeroAddress, seller: ZeroAddress, status: 0 });
      let release!: () => void;
      const read = held === 'channel' ? channels.getSession : getBuyerBalance;
      const answer = await read();
      read.mockClear().mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(answer); }));
      const late = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      before.drop();
      const after = sellerConnection();
      negotiator.getOrCreatePaymentMux(SELLER, after.conn);
      release();

      expect({ late: await late, reserves: after.reserveAuths() }).toEqual({
        late: `error Connection to ${SELLER} failed during request ${REQUEST.requestId}`,
        reserves: [],
      });
    });

    it.each(['the chain read', 'the signing'])('keeps an open channel when the connection drops during %s of a catch-up it cannot sign for', async (during) => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 500_000n);
      if (during === 'the signing') {
        const extend = manager.extendCurrentSpendingAuth.bind(manager);
        vi.spyOn(manager, 'extendCurrentSpendingAuth').mockImplementationOnce(async (...args) => {
          const signed = await extend(...args);
          seller.drop();
          return signed;
        });
      }
      const read = holdNextRead();
      const late = outcomeOf(negotiator.handle402(catchUp402(channelId, 900_000n, 500_000n), PEER, seller.conn, REQUEST));
      await read.started;
      if (during === 'the chain read') seller.drop();
      read.release();

      expect({ late: await late, status: store.getChannel(channelId)?.status }).toEqual({
        late: `error Connection to ${SELLER} failed during request ${REQUEST.requestId}`,
        status: CHANNEL_STATUS.ACTIVE,
      });
    });

    it.each(['channel', 'balance'])('opens no channel over a new connection for a 402 of the dropped one that ends its %s read late', async (held) => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 500_000n);
      // Its channel was closed on-chain, so it needs a new one.
      channels.getSession.mockResolvedValue({ ...chainInfo(RESERVE), status: 2 });
      let release!: () => void;
      const read = held === 'channel' ? channels.getSession : getBuyerBalance;
      const answer = await read();
      read.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(answer); }));
      const late = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST));
      await vi.waitFor(() => expect(release).toBeDefined());
      before.drop();
      const after = sellerConnection();
      after.idle = true;
      negotiator.getOrCreatePaymentMux(SELLER, after.conn);
      release();

      expect({ late: await late, opened: after.reserveAuths() }).toEqual({ late: `error Connection to ${SELLER} failed during request ${REQUEST.requestId}`, opened: [] });
    });

    it('signs nothing for a close whose connection drops while it waits behind another signature', async () => {
      const seller = sellerConnection();
      await openChannel(seller, 500_000n);
      let release!: () => void;
      const signature = vi.spyOn(identity.wallet, 'signTypedData')
        .mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve('0x' + '11'.repeat(65)); }));
      const other = manager.resendCurrentSpendingAuth(SELLER, negotiator.getPaymentMux(SELLER)!).catch(() => undefined);
      await vi.waitFor(() => expect(signature).toHaveBeenCalled());
      const queued = vi.spyOn(manager, 'buildCloseChannelRequest');
      const close = outcomeOfClose(negotiator.requestChannelClose(SELLER, seller.conn));
      await vi.waitFor(() => expect(queued).toHaveBeenCalled());

      seller.drop(false);
      release();
      await other;

      expect({ close: await close, signatures: signature.mock.calls.length }).toEqual({
        close: `Connection to ${SELLER} failed before the channel close request was sent`,
        signatures: 1,
      });
    });

    it('signs nothing for a close once its connection dropped, and sends nothing over the new one', async () => {
      const before = sellerConnection();
      const channelId = await openChannel(before, 500_000n);
      expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST))).toBe('retry');
      negotiator.estimateCostFromResponse(PEER, billableResponse());
      const signed = vi.spyOn(manager, 'signPerRequestAuth');
      let release!: () => void;
      vi.spyOn(manager, 'handleNeedAuth').mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
      void negotiator.getPaymentMux(SELLER)!.handleFrame({ type: MessageType.NeedAuth, messageId: 0, payload: NEED_AUTH });
      const close = outcomeOfClose(negotiator.requestChannelClose(SELLER, before.conn));

      before.drop(false);
      const after = sellerConnection();
      negotiator.getOrCreatePaymentMux(SELLER, after.conn);
      release();

      expect({ close: await close, signed: signed.mock.calls.length, sent: [...after.spendingAuths(), ...after.reserveAuths(), ...after.closeRequests()] }).toEqual({
        close: `Connection to ${SELLER} failed before the channel close request was sent`,
        signed: 0,
        sent: [],
      });
      // The response is still paid for, on the new connection.
      await negotiator.sendPostResponseAuthTo(SELLER, after.conn);
      expect(after.spendingAuths()).toHaveLength(1);
    });

    it('sends no close over a new connection for a close asked on the dropped one', async () => {
      const before = sellerConnection();
      await openChannel(before, 500_000n);
      // The close still waits for an authorization being signed for this seller.
      let release!: () => void;
      vi.spyOn(manager, 'handleNeedAuth').mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
      void negotiator.getPaymentMux(SELLER)!.handleFrame({ type: MessageType.NeedAuth, messageId: 0, payload: NEED_AUTH });
      const close = outcomeOfClose(negotiator.requestChannelClose(SELLER, before.conn));

      before.drop();
      const after = sellerConnection();
      negotiator.getOrCreatePaymentMux(SELLER, after.conn);
      release();

      expect({ close: await close, closeRequests: after.closeRequests() }).toEqual({
        close: `Connection to ${SELLER} failed before the channel close request was sent`,
        closeRequests: [],
      });
      // The seller can be asked again, on the new connection.
      expect((await negotiator.requestChannelClose(SELLER, after.conn)).status).toBe('rejected');
      expect(after.closeRequests()).toEqual(['500000']);
    });

    it.each([
      { when: 'the connection drops', end: (seller: SellerConnection) => seller.drop() },
      { when: 'the buyer stops', end: () => negotiator.cleanup() },
    ])('forgets a resend, and the connection it went over, when $when', async ({ end }) => {
      const seller = sellerConnection();
      const channelId = await openChannel(seller, 500_000n);
      expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, seller.conn, REQUEST))).toBe('retry');
      const resends = (negotiator as unknown as { _resentForTarget: Map<string, unknown> })._resentForTarget;
      const before = resends.size;

      end(seller);

      expect({ before, after: resends.size }).toEqual({ before: 1, after: 0 });
    });

    describe('and a new one opens before the teardown of the old one', () => {
      it('resends on the new connection what it resent on the old one, instead of closing the channel', async () => {
        const before = sellerConnection();
        const channelId = await openChannel(before, 500_000n);
        expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST))).toBe('retry');

        before.drop(false);
        const after = sellerConnection();
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
        const outcome = await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, after.conn, REQUEST));

        expect({ outcome, closeRequests: after.closeRequests(), resent: after.spendingAuths() }).toEqual({
          outcome: 'retry',
          closeRequests: [],
          resent: ['500000'],
        });
      });

      it('asks for the close again on the new connection, instead of waiting for the old one to time out', async () => {
        const before = sellerConnection();
        const channelId = await openChannel(before, 500_000n);
        expect(await outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST))).toBe('retry');
        // The seller asks again after the resend had time to land: the buyer
        // asks it to close, and the connection fails before the answer.
        before.answerCloses = false;
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
        const closing = outcomeOf(negotiator.handle402(catchUp402(channelId, 500_000n, 400_000n), PEER, before.conn, REQUEST));
        await vi.waitFor(() => expect(before.closeRequests()).toHaveLength(1));
        before.drop(false);
        const after = sellerConnection();
        let answer!: () => void;
        after.closesAnswered = new Promise((resolve) => { answer = resolve; });
        const close = () => negotiator.requestChannelClose(SELLER, after.conn).then((result) => result.status, (err: Error) => err.message);

        const second = close();
        const first = await closing;
        // The end of the first close leaves the second one's claim in place.
        const third = await close();
        answer();

        expect({ first, second: await second, third, closeRequests: after.closeRequests() }).toEqual({
          first: `error Connection to ${SELLER} failed during request ${REQUEST.requestId}`,
          second: 'rejected',
          third: `A channel close request is already in flight for ${SELLER.slice(0, 12)}...`,
          closeRequests: ['500000'],
        });
      });
    });
  });
});
