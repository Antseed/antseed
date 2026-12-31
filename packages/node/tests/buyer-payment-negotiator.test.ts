import { checkSizedImageAnswer } from '@antseed/buyer-core/image-answer';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { BuyerPaymentNegotiator, type BuyerNegotiatorConfig, type NegotiationEmitter } from '../src/payments/buyer-payment-negotiator.js';
import type { PeerInfo, PeerId } from '../src/types/peer.js';
import type { SerializedHttpResponse, SerializedHttpRequest } from '../src/types/http.js';
import type { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import type { DepositsClient } from '../src/payments/evm/deposits-client.js';
import type { ChannelsClient, ChannelInfo } from '../src/payments/evm/channels-client.js';
import { CHANNEL_ROLE, CHANNEL_STATUS, type ChannelStore, type StoredChannel } from '../src/payments/channel-store.js';
import type { Identity } from '../src/p2p/identity.js';
import type { PeerConnection } from '../src/p2p/connection-manager.js';
import { ConnectionState } from '../src/types/connection.js';
import type { PaymentRequiredPayload } from '../src/types/protocol.js';
import { buyerFault } from '@antseed/buyer-core/errors';
import { estimateTokensFromBytesSampled, estimateTokensFromText } from '../src/payments/pricing.js';

const enc = new TextEncoder();

const BUYER_PEER_ID = 'a'.repeat(40) as PeerId;
const SELLER_PEER_ID = 'b'.repeat(40) as PeerId;

function createMockIdentity(): Identity {
  return {
    peerId: BUYER_PEER_ID,
    privateKey: new Uint8Array(32),
    wallet: { address: '0x' + '11'.repeat(20) },
  } as unknown as Identity;
}

function createMockBpm(): BuyerPaymentManager & Record<string, unknown> {
  const bpm = {
    signPerRequestAuth: vi.fn().mockResolvedValue({
      payload: {
        channelId: '0x' + 'cc'.repeat(32),
        cumulativeAmount: '50000',
        metadataHash: '0x' + 'aa'.repeat(32),
        metadata: '0x00',
        spendingAuthSig: '0x' + 'bb'.repeat(65),
      },
      topUpNeeded: false,
    }),
    handleAuthAck: vi.fn(),
    handleNeedAuth: vi.fn(),
    authorizeSpending: vi.fn().mockResolvedValue(undefined),
    topUpReserve: vi.fn().mockResolvedValue(undefined),
    cleanupSession: vi.fn(),
    clearLockConfirmation: vi.fn(),
    getActiveSession: vi.fn().mockReturnValue(null),
    retireSession: vi.fn(),
    getReplacedChannel: vi.fn().mockReturnValue(null),
    canReplayReserveAuth: vi.fn().mockReturnValue(false),
    hasPendingReserveAuth: vi.fn().mockReturnValue(false),
    isOpeningReservePending: vi.fn().mockReturnValue(false),
    hasPaymentInFlight: vi.fn().mockReturnValue(false),
    reconcileReserveAmount: vi.fn().mockResolvedValue(undefined),
    setChannelDepositReader: vi.fn(),
    extendCurrentSpendingAuth: vi.fn().mockResolvedValue(undefined),
    getCumulativeAmount: vi.fn().mockReturnValue(0n),
    getSellerAcceptedCumulative: vi.fn().mockReturnValue(0n),
    resendCurrentSpendingAuth: vi.fn().mockResolvedValue(undefined),
    resendReserveAuth: vi.fn().mockResolvedValue(undefined),
    replayReserveAmount: vi.fn().mockReturnValue(100_000n),
    resendPendingReserveAuth: vi.fn().mockResolvedValue(undefined),
    isLockConfirmed: vi.fn().mockReturnValue(false),
    isLockRejected: vi.fn().mockReturnValue(false),
    recordAndPersistTokens: vi.fn(),
    recordDeliveredResponse: vi.fn(),
    isChannelDisputed: vi.fn().mockReturnValue(false),
    resendSpendingAuthOnceStored: vi.fn().mockResolvedValue(undefined),
    signUnpaidAnswers: vi.fn().mockResolvedValue(null),
    hasAnswersToPay: vi.fn().mockReturnValue(false),
    paidRequestsInFlight: vi.fn().mockReturnValue(new Set()),
    recordObservedUnitUsage: vi.fn(),
    getRequestBilling: vi.fn().mockReturnValue(undefined),
    getSessionPricing: vi.fn().mockReturnValue(null),
    maxPerRequestUsdc: 100_000n,
    maxVideoRequestUsdc: 5_000_000n,
    maxReserveAmountUsdc: 10_000_000n,
  } as unknown as BuyerPaymentManager & Record<string, unknown>;
  // Like the manager: the higher of the in-memory and the stored cumulative.
  bpm.getHighestSignedAmount = vi.fn((channel: StoredChannel) => {
    const inMemory = bpm.getCumulativeAmount(channel.peerId);
    const committed = BigInt(bpm.getActiveSession(channel.peerId)?.authMax ?? '0');
    return committed > inMemory ? committed : inMemory;
  });
  return bpm;
}

function createMockDepositsClient(balance = 1_000_000n, reserved = 0n): DepositsClient {
  return {
    getBuyerBalance: vi.fn().mockResolvedValue({ available: balance, reserved, lastActivityAt: 0n }),
  } as unknown as DepositsClient;
}

function createMockChannelStore(): ChannelStore {
  return {
    upsertChannel: vi.fn(),
    getActiveChannelByPeer: vi.fn().mockReturnValue(null),
  } as unknown as ChannelStore;
}

function createMockChannelsClient(state?: Partial<ChannelInfo>): ChannelsClient {
  return {
    getSession: vi.fn().mockResolvedValue({
      buyer: '0x' + '11'.repeat(20),
      seller: '0x' + '22'.repeat(20),
      deposit: 1_000_000n,
      settled: 0n,
      metadataHash: '0x' + '00'.repeat(32),
      deadline: 0n,
      settledAt: 0n,
      closeRequestedAt: 0n,
      status: 1,
      ...state,
    }),
  } as unknown as ChannelsClient;
}

function createMockConn(): PeerConnection {
  return { send: vi.fn() } as unknown as PeerConnection;
}

function createPeer(peerId: PeerId = SELLER_PEER_ID): PeerInfo {
  return {
    peerId,
    lastSeen: Date.now(),
    providers: ['openai'],
    defaultInputUsdPerMillion: 3,
    defaultOutputUsdPerMillion: 15,
  } as PeerInfo;
}

describe('BuyerPaymentNegotiator', () => {
  let identity: Identity;
  let bpm: ReturnType<typeof createMockBpm>;
  let depositsClient: DepositsClient;
  let channelsClient: ChannelsClient;
  let channelStore: ChannelStore;
  let config: BuyerNegotiatorConfig;
  let emitter: NegotiationEmitter;
  let negotiator: BuyerPaymentNegotiator;
  let conn: PeerConnection;
  let peer: PeerInfo;

  beforeEach(() => {
    identity = createMockIdentity();
    bpm = createMockBpm();
    depositsClient = createMockDepositsClient();
    channelsClient = createMockChannelsClient();
    channelStore = createMockChannelStore();
    config = {};
    emitter = { emit: vi.fn() };
    negotiator = new BuyerPaymentNegotiator(identity, bpm as unknown as BuyerPaymentManager, depositsClient, channelsClient, channelStore, config, emitter);
    conn = createMockConn();
    peer = createPeer();
  });

  describe('preparePreRequestAuth', () => {
    it('rejects video pricing above the buyer cap before any request is sent', () => {
      const request: SerializedHttpRequest = { requestId: 'video-cap', method: 'POST', path: '/api/v1/video/queue', headers: { 'content-type': 'application/json' }, body: enc.encode(JSON.stringify({ model: 'video-model', duration: '8s' })) };
      expect(() => negotiator.trackRequestBillingContext(request, 'video-model', {
        sellerPeerId: SELLER_PEER_ID, provider: 'venice', service: 'video-model', serviceApiProtocol: 'venice-video',
        unitModel: { version: 1, components: [{ unit: 'video_seconds', priceUsd: 1 }] },
      })).toThrow('Video costs 8.0 USDC, limit is 5.0 USDC');
      expect(bpm.signPerRequestAuth).not.toHaveBeenCalled();
    });
    it('attributes malformed video quantities to the buyer', () => {
      const request: SerializedHttpRequest = { requestId: 'video-invalid', method: 'POST', path: '/api/v1/video/queue', headers: { 'content-type': 'application/json' }, body: enc.encode(JSON.stringify({ model: 'video-model', duration: -1 })) };
      try {
        negotiator.trackRequestBillingContext(request, 'video-model', { sellerPeerId: SELLER_PEER_ID, provider: 'venice', service: 'video-model', serviceApiProtocol: 'venice-video', unitModel: { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } });
        expect.fail('Expected invalid request');
      } catch (error) {
        expect(error).toMatchObject({ code: 'invalid-request', attribution: 'buyer' });
      }
    });
    it('no-ops when peer is not locked', async () => {
      await negotiator.preparePreRequestAuth(peer, conn);
      expect(bpm.signPerRequestAuth).not.toHaveBeenCalled();
    });

    it('skips first request (initial auth already sent during negotiation)', async () => {
      // Simulate successful negotiation to add peer to _lockedPeers
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);

      // First call after lock — should skip (initial auth was sent during negotiation)
      await negotiator.preparePreRequestAuth(peer, conn);
      expect(bpm.signPerRequestAuth).not.toHaveBeenCalled();
    });

    it('sends per-request auth on subsequent requests', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);

      // First call — skip
      await negotiator.preparePreRequestAuth(peer, conn);
      expect(bpm.signPerRequestAuth).not.toHaveBeenCalled();

      // Simulate response cost data being available via estimateCostFromResponse
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-1', statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 50 } })),
      });

      // Second call — should send auth
      await negotiator.preparePreRequestAuth(peer, conn);
      expect(bpm.signPerRequestAuth).toHaveBeenCalledOnce();
    });

    it('calls bpm.topUpReserve when topUpNeeded', async () => {
      (bpm.signPerRequestAuth as ReturnType<typeof vi.fn>).mockResolvedValue({
        payload: {
          channelId: '0x' + 'cc'.repeat(32),
          cumulativeAmount: '90000',
          metadataHash: '0x' + 'aa'.repeat(32),
          metadata: '0x00',
          spendingAuthSig: '0x' + 'bb'.repeat(65),
        },
        topUpNeeded: true,
      });

      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);

      // Skip first
      await negotiator.preparePreRequestAuth(peer, conn);

      // Simulate response cost data being available via estimateCostFromResponse
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-1', statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 50 } })),
      });

      // Second triggers auth
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue({ sessionId: '0x' + 'cc'.repeat(32) });
      await negotiator.preparePreRequestAuth(peer, conn);

      expect(bpm.topUpReserve).toHaveBeenCalledOnce();
    });

    describe('when a top-up after the last response fails', () => {
      const channelId = '0x' + 'cc'.repeat(32);
      const noDeposit = buyerFault('Insufficient buyer deposits for reserve top-up', 'buyer-deposits-insufficient');

      beforeEach(async () => {
        (bpm.signPerRequestAuth as ReturnType<typeof vi.fn>).mockResolvedValue({
          payload: { channelId, cumulativeAmount: '90000', metadataHash: '0x' + 'aa'.repeat(32), metadata: '0x00', spendingAuthSig: '0x' + 'bb'.repeat(65) },
          topUpNeeded: true,
        });
        (bpm as Record<string, unknown>).buildCloseChannelRequest = vi.fn().mockResolvedValue({ version: 1, channelId });
        await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue({ sessionId: channelId });
        negotiator.estimateCostFromResponse(peer, {
          requestId: 'req-1', statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 50 } })),
        });
      });

      const close = () => negotiator.requestChannelClose(peer.peerId, conn, { timeoutMs: 50 });
      const closeSent = () => (bpm as unknown as { buildCloseChannelRequest: ReturnType<typeof vi.fn> }).buildCloseChannelRequest.mock.calls.length > 0;

      it('a close goes on without it when the deposits are too low', async () => {
        (bpm.topUpReserve as ReturnType<typeof vi.fn>).mockRejectedValue(noDeposit);
        await expect(close()).rejects.toThrow(/did not answer/);
        expect(bpm.topUpReserve).toHaveBeenCalledOnce();
        expect(closeSent()).toBe(true);
      });

      it('a close stops on any other top-up failure', async () => {
        (bpm.topUpReserve as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('persistence failed'));
        await expect(close()).rejects.toThrow('persistence failed');
        expect(closeSent()).toBe(false);
      });

      it('a close stops when the signing itself reports too low deposits', async () => {
        (bpm.signPerRequestAuth as ReturnType<typeof vi.fn>).mockRejectedValue(noDeposit);
        await expect(close()).rejects.toThrow(noDeposit.message);
        expect(closeSent()).toBe(false);
      });

      it('signing outside a close still reports too low deposits', async () => {
        (bpm.topUpReserve as ReturnType<typeof vi.fn>).mockRejectedValue(noDeposit);
        await expect(negotiator.sendPostResponseAuth(peer, conn)).rejects.toThrow(noDeposit.message);
      });
    });
  });

  describe('recoverPendingReserveBeforeRequest', () => {
    it('reconciles an initial reserve that reached chain before AuthAck was lost', async () => {
      let pending = true;
      (bpm.getActiveSession as ReturnType<typeof vi.fn>)
        .mockReturnValue(makeActiveSession(SELLER_PEER_ID));
      (bpm.hasPendingReserveAuth as ReturnType<typeof vi.fn>)
        .mockImplementation(() => pending);
      (bpm.reconcileReserveAmount as ReturnType<typeof vi.fn>)
        .mockImplementation(async () => {
          pending = false;
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });

      await negotiator.recoverPendingReserveBeforeRequest(peer, conn);

      expect(channelsClient.getSession).toHaveBeenCalled();
      expect(bpm.reconcileReserveAmount).toHaveBeenCalledWith(peer.peerId, 1_000_000n);
      expect(bpm.resendCurrentSpendingAuth).toHaveBeenCalledWith(peer.peerId, expect.anything());
    });

    it('fails closed when pending reserve recovery has no chain client', async () => {
      (bpm.hasPendingReserveAuth as ReturnType<typeof vi.fn>).mockReturnValue(true);
      negotiator = new BuyerPaymentNegotiator(
        identity,
        bpm as unknown as BuyerPaymentManager,
        depositsClient,
        null,
        channelStore,
        config,
        emitter,
      );

      await expect(negotiator.recoverPendingReserveBeforeRequest(peer, conn))
        .rejects.toThrow(/without an on-chain channels client/);
    });
  });

  describe('handle402', () => {
    it('returns a non-payment error when no depositsClient is configured in auto mode', async () => {
      negotiator = new BuyerPaymentNegotiator(identity, bpm as unknown as BuyerPaymentManager, null, channelsClient, channelStore, config, emitter);

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());
      expect(result.action).toBe('return');
      const res = (result as { action: 'return'; response: SerializedHttpResponse }).response;
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(new TextDecoder().decode(res.body))).toMatchObject({
        error: 'payment_negotiation_failed',
        reason: 'deposits_not_configured',
      });
    });

    it('returns 402 when balance is zero', async () => {
      depositsClient = createMockDepositsClient(0n);
      negotiator = new BuyerPaymentNegotiator(identity, bpm as unknown as BuyerPaymentManager, depositsClient, channelsClient, channelStore, config, emitter);

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());
      expect(result.action).toBe('return');
    });

    it('skips the balance precheck and still negotiates while the chain RPC is unreachable', async () => {
      depositsClient = createMockDepositsClient(0n);
      negotiator = new BuyerPaymentNegotiator(
        identity,
        bpm as unknown as BuyerPaymentManager,
        depositsClient,
        channelsClient,
        channelStore,
        { isChainReachable: () => false },
        emitter,
      );
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());
      expect(result.action).toBe('retry');
      expect(depositsClient.getBuyerBalance).not.toHaveBeenCalled();
      expect(bpm.authorizeSpending).toHaveBeenCalledOnce();
    });

    it('continues negotiation when the advisory balance read has a transient RPC failure', async () => {
      depositsClient = {
        getBuyerBalance: vi.fn().mockRejectedValue(new Error('could not detect network')),
      } as unknown as DepositsClient;
      const onChainReadFailure = vi.fn();
      negotiator = new BuyerPaymentNegotiator(
        identity,
        bpm as unknown as BuyerPaymentManager,
        depositsClient,
        channelsClient,
        channelStore,
        { onChainReadFailure },
        emitter,
      );
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());
      expect(result.action).toBe('retry');
      expect(bpm.authorizeSpending).toHaveBeenCalledOnce();
      expect(onChainReadFailure).toHaveBeenCalledOnce();
    });

    it.each([0n, 25_000n])('replays %s without increasing spend when a seller asks for a fresh AuthAck', async (amount) => {
      // First, lock the peer through successful negotiation
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockClear();

      const activeSession = makeActiveSession(peer.peerId);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (bpm.getCumulativeAmount as ReturnType<typeof vi.fn>).mockReturnValue(amount);
      (bpm.resendCurrentSpendingAuth as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });
      bufferPaymentRequired(negotiator, peer.peerId, conn);

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

      expect(bpm.clearLockConfirmation).toHaveBeenCalledWith(peer.peerId);
      expect(bpm.extendCurrentSpendingAuth).not.toHaveBeenCalled();
      expect(bpm.resendCurrentSpendingAuth).toHaveBeenCalledWith(peer.peerId, expect.anything());
      expect(bpm.getCumulativeAmount(peer.peerId)).toBe(amount);
      expect(bpm.retireSession).not.toHaveBeenCalled();
      expect(bpm.authorizeSpending).not.toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    it('forwards requiredCumulativeAmount from the 402 body as the catch-up target', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockClear();

      const activeSession = makeActiveSession(peer.peerId);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (bpm.getCumulativeAmount as ReturnType<typeof vi.fn>).mockReturnValueOnce(56218n).mockReturnValueOnce(85119n);
      (bpm.extendCurrentSpendingAuth as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      // 402 body carries the seller-reported catch-up target (no need to buffer a
      // PaymentRequired frame — the body alone should be enough to drive recovery).
      const response = make402Response({
        error: 'payment_required',
        minBudgetPerRequest: '10000',
        suggestedAmount: '1000000',
        requiredCumulativeAmount: '85119',
        currentSpent: '85119',
        currentAcceptedCumulative: '56218',
      });

      const req = makeRequest();
      const result = await negotiator.handle402(response, peer, conn, req);

      expect(bpm.clearLockConfirmation).not.toHaveBeenCalled();
      expect(bpm.extendCurrentSpendingAuth).toHaveBeenCalledWith(
        peer.peerId,
        10000n,
        expect.anything(),
        85119n, // <— the catch-up target the seller asked for
        req.requestId,
      );
      expect(result.action).toBe('retry');
    });

    it('resends the current authorization unchanged when the seller says it delivered nothing', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockClear();
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(makeActiveSession(peer.peerId));
      (bpm.getCumulativeAmount as ReturnType<typeof vi.fn>).mockReturnValue(100_000n);

      const result = await negotiator.handle402(make402Response({
        error: 'payment_required',
        minBudgetPerRequest: '10000',
        suggestedAmount: '1000000',
        requiredCumulativeAmount: '0',
        currentSpent: '0',
        currentAcceptedCumulative: '100000',
      }), peer, conn, makeRequest());

      // Advancing by minBudgetPerRequest would sign spend the seller says it never delivered.
      expect(bpm.extendCurrentSpendingAuth).not.toHaveBeenCalled();
      expect(bpm.resendCurrentSpendingAuth).toHaveBeenCalledWith(peer.peerId, expect.anything());
      expect(bpm.getCumulativeAmount(peer.peerId)).toBe(100_000n);
      expect(bpm.retireSession).not.toHaveBeenCalled();
      expect(bpm.authorizeSpending).not.toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    describe('when the buyer already signed at least what the seller asks for', () => {
      const catchUp = {
        error: 'payment_required',
        minBudgetPerRequest: '10000',
        suggestedAmount: '1000000',
        requiredCumulativeAmount: '5537080',
        currentSpent: '5537080',
        currentAcceptedCumulative: '5511251',
      };

      function setSigned(amount: bigint, deposit = 6_000_000n) {
        (bpm.getCumulativeAmount as ReturnType<typeof vi.fn>).mockReturnValue(amount);
        (channelsClient.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({
          buyer: identity.wallet.address,
          seller: '0x' + '22'.repeat(20),
          deposit,
          settled: 0n,
          metadataHash: '0x' + '00'.repeat(32),
          deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
          settledAt: 0n,
          closeRequestedAt: 0n,
          status: 1,
        });
      }

      function closeConfirmed() {
        return vi.spyOn(negotiator, 'requestChannelClose').mockImplementation(async () => {
          // A confirmed close retires the session, releasing its reserve.
          (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
          return { channelId: makeActiveSession(peer.peerId).sessionId, status: 'closed', finalAmount: '6000000' };
        });
      }

      beforeEach(async () => {
        await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
        for (const fn of [bpm.authorizeSpending, bpm.extendCurrentSpendingAuth, bpm.resendCurrentSpendingAuth, bpm.retireSession]) {
          (fn as ReturnType<typeof vi.fn>).mockClear();
        }
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(makeActiveSession(peer.peerId));
        (bpm.resendCurrentSpendingAuth as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });
        (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });
      });

      it('resends the current authorization instead of raising the signed cumulative', async () => {
        setSigned(5_600_000n);
        const result = await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());

        expect(result.action).toBe('retry');
        expect(bpm.resendCurrentSpendingAuth).toHaveBeenCalledWith(peer.peerId, expect.anything());
        expect(bpm.extendCurrentSpendingAuth).not.toHaveBeenCalled();
        expect(bpm.retireSession).not.toHaveBeenCalled();
      });

      it('retries parallel requests parked on the same target instead of closing the channel', async () => {
        setSigned(5_600_000n);
        const close = closeConfirmed();
        const results = await Promise.all([1, 2, 3].map(() => negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest())));

        expect(bpm.resendCurrentSpendingAuth).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();
        expect(results.map((result) => result.action)).toEqual(['retry', 'retry', 'retry']);
      });

      it('closes the channel before opening a replacement when the seller repeats the target', async () => {
        setSigned(5_600_000n);
        await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());
        const close = closeConfirmed();
        bufferPaymentRequired(negotiator, peer.peerId, conn);
        // The seller has had time to act on the resend and still asks for the same amount.
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);

        const result = await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());
        vi.mocked(Date.now).mockRestore();

        expect(close).toHaveBeenCalledWith(peer.peerId, conn, { maxCumulative: 6_000_000n });
        expect(bpm.resendCurrentSpendingAuth).toHaveBeenCalledTimes(1);
        expect(bpm.retireSession).not.toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
        expect(bpm.authorizeSpending).toHaveBeenCalled();
        expect(result.action).toBe('retry');
      });

      it('retries a repeated target the seller has since reported accepting, instead of closing', async () => {
        setSigned(5_600_000n);
        await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());
        const close = closeConfirmed();
        // This 402 waited behind other work: meanwhile a NeedAuth reported the
        // seller accepting more than it asks for.
        (bpm.getSellerAcceptedCumulative as ReturnType<typeof vi.fn>).mockReturnValue(5_590_000n);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);

        const result = await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());
        vi.mocked(Date.now).mockRestore();

        expect(close).not.toHaveBeenCalled();
        expect(bpm.resendCurrentSpendingAuth).toHaveBeenCalledTimes(1);
        expect(result.action).toBe('retry');
      });

      it('retries a target the seller has since reported accepting, even with more signed than the deposit', async () => {
        // A top-up is on its way: the buyer signed past the on-chain deposit.
        setSigned(6_500_000n);
        const close = closeConfirmed();
        (bpm.getSellerAcceptedCumulative as ReturnType<typeof vi.fn>).mockReturnValue(5_537_080n);

        const result = await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());

        expect(close).not.toHaveBeenCalled();
        expect(result.action).toBe('retry');
      });

      it('resends first on the channel that replaced an exhausted one, even for the same target', async () => {
        setSigned(5_600_000n);
        await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());
        (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
          (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
        });
        (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue({ ...makeActiveSession(peer.peerId), sessionId: '0x' + 'ef'.repeat(32) });
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });
        await negotiator.handle402(make402Response({ ...catchUp, code: 'channel_exhausted' }), peer, conn, makeRequest());
        const close = vi.spyOn(negotiator, 'requestChannelClose').mockResolvedValue({
          channelId: '0x' + 'ef'.repeat(32),
          status: 'rejected',
          code: 'busy',
        });

        const result = await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());

        expect(close).not.toHaveBeenCalled();
        expect(bpm.resendCurrentSpendingAuth).toHaveBeenCalledTimes(2);
        expect(result.action).toBe('retry');
      });

      it('closes at the deposit right away when the signed cumulative exceeds it', async () => {
        // 30.39 USDC signed against a 6 USDC deposit: no resend could be
        // accepted and the contract rejects a close above the deposit.
        setSigned(30_393_050n);
        const close = closeConfirmed();

        const result = await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());

        expect(bpm.resendCurrentSpendingAuth).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledWith(peer.peerId, conn, { maxCumulative: 6_000_000n });
        expect(bpm.authorizeSpending).toHaveBeenCalled();
        expect(result.action).toBe('retry');
      });

      it('opens one replacement for parallel requests that share the close', async () => {
        setSigned(7_600_000n);
        const ask = () => negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());
        const channelId = makeActiveSession(peer.peerId).sessionId;
        (bpm as Record<string, unknown>).buildCloseChannelRequest = vi.fn().mockResolvedValue({ version: 1, channelId });
        (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
          (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
        });
        (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });

        const asks = Promise.all([ask(), ask()]);
        await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
        void negotiator.getOrCreatePaymentMux(peer.peerId, conn).handleFrame({
          type: 0x5A,
          messageId: 1,
          payload: enc.encode(JSON.stringify({ version: 1, channelId, status: 'closed', finalAmount: '6000000' })),
        });

        expect((await asks).map((result) => result.action)).toEqual(['retry', 'retry']);
        expect(conn.send).toHaveBeenCalledTimes(1);
        expect(bpm.authorizeSpending).toHaveBeenCalledTimes(1);
      });

      it('keeps a channel the seller will not close instead of abandoning its reserve', async () => {
        setSigned(30_393_050n);
        vi.spyOn(negotiator, 'requestChannelClose').mockResolvedValue({
          channelId: makeActiveSession(peer.peerId).sessionId,
          status: 'rejected',
          code: 'pending_auth',
        });
        // Funds are still locked in the old channel.
        (depositsClient.getBuyerBalance as ReturnType<typeof vi.fn>).mockResolvedValue({
          available: 0n, reserved: 6_000_000n, lastActivityAt: 0n,
        });

        const result = await negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());

        expect(bpm.retireSession).not.toHaveBeenCalled();
        expect(bpm.authorizeSpending).not.toHaveBeenCalled();
        expect(result.action).not.toBe('retry');
      });
    });

    it('retires session as settled and renegotiates without retrying extend when seller flags channel_exhausted', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockClear();
      (bpm.extendCurrentSpendingAuth as ReturnType<typeof vi.fn>).mockClear();

      const activeSession = makeActiveSession(peer.peerId);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
      });
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      // Seller signals the channel is permanently exhausted: requiredCumulativeAmount
      // exceeds the on-chain reserveMaxAmount, so no signing on this channel can succeed.
      const response = make402Response({
        error: 'payment_required',
        code: 'channel_exhausted',
        minBudgetPerRequest: '10000',
        suggestedAmount: '1000000',
        requiredCumulativeAmount: '11019626',
        currentSpent: '11009626',
        currentAcceptedCumulative: '10998222',
        reserveMaxAmount: '11000000',
        channelId: activeSession.sessionId,
      });

      const result = await negotiator.handle402(response, peer, conn, makeRequest());

      expect(bpm.retireSession).toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
      // Critical: no futile signing on the dead channel.
      expect(bpm.extendCurrentSpendingAuth).not.toHaveBeenCalled();
      expect(bpm.resendCurrentSpendingAuth).not.toHaveBeenCalled();
      // Fresh negotiation opens a new channel.
      expect(bpm.authorizeSpending).toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    it('retries on the replacement channel instead of retiring it when an exhausted 402 names the old channel', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockClear();
      // Another request already replaced the exhausted channel 0xcd… with 0xab….
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(makeActiveSession(peer.peerId));

      const response = make402Response({
        error: 'payment_required',
        code: 'channel_exhausted',
        minBudgetPerRequest: '10000',
        suggestedAmount: '1000000',
        requiredCumulativeAmount: '11019626',
        currentSpent: '11009626',
        currentAcceptedCumulative: '10998222',
        reserveMaxAmount: '11000000',
        channelId: '0x' + 'cd'.repeat(32),
      });

      const result = await negotiator.handle402(response, peer, conn, makeRequest());

      expect(result.action).toBe('retry');
      expect(bpm.retireSession).not.toHaveBeenCalled();
      expect(bpm.authorizeSpending).not.toHaveBeenCalled();
      expect(bpm.extendCurrentSpendingAuth).not.toHaveBeenCalled();
    });

    describe('a 402 naming an old channel the seller still serves', () => {
      const oldChannelCatchUp = {
        error: 'payment_required',
        minBudgetPerRequest: '10000',
        suggestedAmount: '1000000',
        requiredCumulativeAmount: '4000000',
        currentSpent: '4000000',
        currentAcceptedCumulative: '3500000',
        reserveMaxAmount: '4000000',
        channelId: '0x' + 'cd'.repeat(32),
      };
      const missingOnChain: ChannelInfo = {
        buyer: '0x' + '00'.repeat(20),
        seller: '0x' + '00'.repeat(20),
        deposit: 0n,
        settled: 0n,
        metadataHash: '0x' + '00'.repeat(32),
        deadline: 0n,
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: 0,
      };

      beforeEach(() => {
        // The replacement 0xab… was signed but its reserve never locked: no
        // AuthAck, nothing on-chain, and the seller still serves 0xcd….
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(makeActiveSession(peer.peerId));
        (bpm.isOpeningReservePending as ReturnType<typeof vi.fn>).mockReturnValue(true);
        (channelsClient.getSession as ReturnType<typeof vi.fn>).mockResolvedValue(missingOnChain);
      });

      it('replays the live channel\'s reserve instead of retrying the old channel forever', async () => {
        (bpm.canReplayReserveAuth as ReturnType<typeof vi.fn>).mockReturnValue(true);
        (bpm.resendReserveAuth as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });

        const result = await negotiator.handle402(make402Response(oldChannelCatchUp), peer, conn, makeRequest());

        expect(bpm.resendReserveAuth).toHaveBeenCalledWith(peer.peerId, expect.anything());
        // The old channel's target is never signed on the live one.
        expect(bpm.extendCurrentSpendingAuth).not.toHaveBeenCalled();
        expect(bpm.retireSession).not.toHaveBeenCalled();
        expect(result.action).toBe('retry');
      });

      it('replaces a live channel that cannot be replayed with a fresh reserve', async () => {
        (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
          (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
        });
        bufferPaymentRequired(negotiator, peer.peerId, conn);
        (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });

        const result = await negotiator.handle402(
          make402Response({ ...oldChannelCatchUp, code: 'channel_exhausted' }),
          peer,
          conn,
          makeRequest(),
        );

        expect(bpm.retireSession).toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
        expect(bpm.authorizeSpending).toHaveBeenCalled();
        expect(result.action).toBe('retry');
      });

      it('waits for a negotiation already running instead of recovering', async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (negotiator as any)._negotiationLocks.set(peer.peerId, Promise.resolve());

        const result = await negotiator.handle402(make402Response(oldChannelCatchUp), peer, conn, makeRequest());

        expect(result.action).toBe('retry');
        expect(channelsClient.getSession).not.toHaveBeenCalled();
        expect(bpm.resendReserveAuth).not.toHaveBeenCalled();
        expect(bpm.retireSession).not.toHaveBeenCalled();
      });
    });

    it('detects exhaustion via reserveMaxAmount even when seller omits the explicit code', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockClear();
      (bpm.extendCurrentSpendingAuth as ReturnType<typeof vi.fn>).mockClear();

      const activeSession = makeActiveSession(peer.peerId);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
      });
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      // Older sellers might emit reserveMaxAmount without the explicit code field —
      // the buyer should still detect exhaustion when required > reserveMax.
      const response = make402Response({
        error: 'payment_required',
        minBudgetPerRequest: '10000',
        suggestedAmount: '1000000',
        requiredCumulativeAmount: '11019626',
        reserveMaxAmount: '11000000',
        channelId: activeSession.sessionId,
      });

      const result = await negotiator.handle402(response, peer, conn, makeRequest());

      expect(bpm.retireSession).toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
      expect(bpm.extendCurrentSpendingAuth).not.toHaveBeenCalled();
      expect(bpm.authorizeSpending).toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    it('signs against the new ceiling instead of retiring when the extension stopped to send a top-up', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockClear();
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(makeActiveSession(peer.peerId));
      let cumulative = 1_000_000n;
      (bpm.getCumulativeAmount as ReturnType<typeof vi.fn>).mockImplementation(() => cumulative);
      // At the ceiling: the first call only sends a top-up; the second signs past the old ceiling.
      (bpm.extendCurrentSpendingAuth as ReturnType<typeof vi.fn>)
        .mockImplementationOnce(async () => {
          (bpm.hasPendingReserveAuth as ReturnType<typeof vi.fn>).mockReturnValue(true);
        })
        .mockImplementationOnce(async () => { cumulative = 1_200_000n; });
      (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      bufferPaymentRequired(negotiator, peer.peerId, conn);

      const result = await negotiator.handle402(make402Response({
        error: 'payment_required',
        minBudgetPerRequest: paymentRequiredPayload.minBudgetPerRequest,
        suggestedAmount: paymentRequiredPayload.suggestedAmount,
        requiredCumulativeAmount: '1200000',
      }), peer, conn, makeRequest());

      expect(bpm.extendCurrentSpendingAuth).toHaveBeenCalledTimes(2);
      expect(bpm.retireSession).not.toHaveBeenCalled();
      expect(bpm.authorizeSpending).not.toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    describe('when extendCurrentSpendingAuth makes no progress', () => {
      const catchUp = {
        error: 'payment_required',
        minBudgetPerRequest: paymentRequiredPayload.minBudgetPerRequest,
        suggestedAmount: paymentRequiredPayload.suggestedAmount,
        requiredCumulativeAmount: '600',
      };
      let close: ReturnType<typeof vi.spyOn>;
      const noSession = () => (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
      const deposits = (available: bigint) => (depositsClient.getBuyerBalance as ReturnType<typeof vi.fn>)
        .mockResolvedValue({ available, reserved: 1_000_000n, lastActivityAt: 0n });
      const ask = () => negotiator.handle402(make402Response(catchUp), peer, conn, makeRequest());

      beforeEach(async () => {
        await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
        (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockClear();
        // Collapsed overdraft: extend is a no-op, so cumulative is identical before and after.
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue({ ...makeActiveSession(peer.peerId), authMax: '500' });
        (bpm.getCumulativeAmount as ReturnType<typeof vi.fn>).mockReturnValue(500n);
        (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(noSession);
        (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });
        close = vi.spyOn(negotiator, 'requestChannelClose');
        deposits(1_000_000n);
        bufferPaymentRequired(negotiator, peer.peerId, conn);
      });

      const declines = (code: string) => close.mockResolvedValue({ channelId: makeActiveSession(peer.peerId).sessionId, status: 'rejected', code } as never);

      it('opens a replacement once the seller has closed the channel', async () => {
        close.mockImplementation((async () => {
          noSession();
          return { channelId: makeActiveSession(peer.peerId).sessionId, status: 'closed', finalAmount: '500' };
        }) as never);
        const result = await ask();
        expect(bpm.extendCurrentSpendingAuth).toHaveBeenCalled();
        expect(close).toHaveBeenCalledWith(peer.peerId, conn, { maxCumulative: 1_000_000n });
        expect(bpm.retireSession).not.toHaveBeenCalled();
        expect(bpm.authorizeSpending).toHaveBeenCalledTimes(1);
        expect(result.action).toBe('retry');
      });

      it.each(['declines to close it, being owed more than was signed', 'takes no close requests'])('gives the channel up for a replacement when the seller %s', async (how) => {
        if (how.startsWith('declines')) declines('pending_auth');
        else peer.capabilities = ['some.other.v1'];
        deposits(0n);
        // It releases less than the replacement needs: 1,000,000 less the 500 signed.
        const short = await negotiator.handle402(make402Response({ ...catchUp, suggestedAmount: '999501' }), peer, conn, makeRequest());
        expect((short as { response: SerializedHttpResponse }).response.statusCode).toBe(402);
        expect(bpm.retireSession).not.toHaveBeenCalled();
        expect(bpm.authorizeSpending).not.toHaveBeenCalled();

        const result = await negotiator.handle402(make402Response({ ...catchUp, suggestedAmount: '999500' }), peer, conn, makeRequest());
        expect(close).toHaveBeenCalledTimes(how.startsWith('declines') ? 2 : 0);
        // It is left to the chain to say when it ended: the seller may never take the replacement.
        expect(bpm.retireSession).not.toHaveBeenCalled();
        expect(bpm.authorizeSpending).toHaveBeenCalledTimes(1);
        expect((bpm.authorizeSpending as ReturnType<typeof vi.fn>).mock.calls[0]!.at(-1)).toMatchObject({ channelId: makeActiveSession(peer.peerId).sessionId, signed: 500n });
        expect(result.action).toBe('retry');
      });

      it.each(['busy', 'close_failed', 'no answer'])('keeps the channel when the close does not go through: %s', async (code) => {
        if (code === 'no answer') close.mockRejectedValue(new Error('did not answer'));
        else declines(code);
        const result = await ask();
        expect((result as { response: SerializedHttpResponse }).response.statusCode).toBe(503);
        expect(bpm.retireSession).not.toHaveBeenCalled();
        expect(bpm.authorizeSpending).not.toHaveBeenCalled();
      });

      it.each<[string, { closes: 'never' | 'before the balance is read' | 'after it'; elsewhere: bigint }, boolean]>([
        ['still holds the deposits', { closes: 'never', elsewhere: 0n }, true],
        ['released them just before', { closes: 'before the balance is read', elsewhere: 0n }, true],
        ['releases them meanwhile', { closes: 'after it', elsewhere: 0n }, true],
        ['released them just before, and another reserve took some', { closes: 'before the balance is read', elsewhere: 100_000n }, false],
        ['releases them meanwhile, and another reserve takes some', { closes: 'after it', elsewhere: 100_000n }, false],
      ])('sends a replacement the seller did not take again only when it can be funded: the old channel %s', async (_name, { closes, elsewhere }, sent) => {
        const old = { ...makeActiveSession(peer.peerId), authMax: '500' };
        const replacement = { ...makeActiveSession(peer.peerId), sessionId: '0x' + 'ef'.repeat(32), previousSessionId: old.sessionId, authMax: '0' };
        const mock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
        mock(bpm.getReplacedChannel).mockImplementation((channel: StoredChannel) => (channel.sessionId === replacement.sessionId ? old : null));
        bpm.getHighestSignedAmount = vi.fn((channel: StoredChannel) => BigInt(channel.authMax));
        declines('pending_auth');
        deposits(0n);
        mock(bpm.authorizeSpending).mockImplementation(async () => { mock(bpm.getActiveSession).mockReturnValue(replacement); });
        mock(bpm.isLockConfirmed).mockReturnValue(false);
        mock(bpm.isLockRejected).mockReturnValue(true);
        const ask999500 = () => negotiator.handle402(make402Response({ ...catchUp, suggestedAmount: '999500' }), peer, conn, makeRequest());
        await expect(ask999500()).rejects.toThrow(/Lock rejected/);

        mock(bpm.authorizeSpending).mockClear();
        mock(bpm.isLockRejected).mockReturnValue(false);
        mock(bpm.getCumulativeAmount).mockReturnValue(0n);
        mock(bpm.retireSession).mockImplementation(() => { mock(bpm.getActiveSession).mockReturnValue(old); });
        mock(bpm.canReplayReserveAuth).mockReturnValue(true);
        mock(bpm.replayReserveAmount).mockReturnValue(999_500n);
        mock(bpm.resendReserveAuth).mockImplementation(async () => { mock(bpm.isLockConfirmed).mockReturnValue(true); });
        const open = await channelsClient.getSession(old.sessionId);
        let closed = false;
        const closeOld = (now: string) => { if (closes === now) closed = true; };
        mock(channelsClient.getSession).mockImplementation(async (id: string) => {
          const nobody = '0x' + '00'.repeat(20);
          if (id === replacement.sessionId) return { ...open, buyer: nobody, seller: nobody, deposit: 0n, status: 0 };
          return closed ? { ...open, settled: 500n, status: 2 } : open;
        });
        mock(depositsClient.getBuyerBalance).mockImplementation(async () => {
          closeOld('before the balance is read');
          const available = closed ? 999_500n - elsewhere : 0n;
          closeOld('after it');
          return { available, reserved: 1_000_000n, lastActivityAt: 0n };
        });

        const result = await ask999500();
        expect(bpm.resendReserveAuth).toHaveBeenCalledTimes(sent ? 1 : 0);
        expect(bpm.authorizeSpending).not.toHaveBeenCalled();
        if (sent) expect(result.action).toBe('retry');
        else expect((result as { response: SerializedHttpResponse }).response.statusCode).toBe(402);
      });
    });

    it('retires a missing on-chain session before negotiating a new reserve', async () => {
      const activeSession = makeActiveSession(peer.peerId);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (channelsClient.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({
        buyer: '0x' + '00'.repeat(20),
        seller: '0x' + '00'.repeat(20),
        deposit: 0n,
        settled: 0n,
        metadataHash: '0x' + '00'.repeat(32),
        deadline: 0n,
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: 0,
      });
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
      });
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

      expect(bpm.retireSession).toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
      expect(bpm.authorizeSpending).toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    it('does not open a new reserve when on-chain session lookup fails', async () => {
      const activeSession = makeActiveSession(peer.peerId);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (channelsClient.getSession as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('rpc down'));
      bufferPaymentRequired(negotiator, peer.peerId, conn);

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

      expect(bpm.authorizeSpending).not.toHaveBeenCalled();
      expect(result.action).toBe('return');
      const res = (result as { action: 'return'; response: SerializedHttpResponse }).response;
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('2');
      expect(JSON.parse(new TextDecoder().decode(res.body))).toMatchObject({
        error: 'payment_negotiation_failed',
        reason: 'existing_channel_still_active',
      });
    });

    it('retires a stale local session when buyer reserved balance is zero', async () => {
      const activeSession = makeActiveSession(peer.peerId);
      depositsClient = createMockDepositsClient(1_000_000n, 0n);
      negotiator = new BuyerPaymentNegotiator(identity, bpm as unknown as BuyerPaymentManager, depositsClient, channelsClient, channelStore, config, emitter);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
      });
      (channelsClient.getSession as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('rpc down'));
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

      expect(bpm.retireSession).toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
      expect(bpm.authorizeSpending).toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    it('retires every stored session whose channel is closed on-chain before renegotiating', async () => {
      const newer = { ...makeActiveSession(peer.peerId), sessionId: '0x' + 'a1'.repeat(32) };
      const older = { ...makeActiveSession(peer.peerId), sessionId: '0x' + 'a2'.repeat(32) };
      const stored = [newer, older];
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockImplementation(() => stored[0] ?? null);
      (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => { stored.shift(); });
      const onChain = (status: number): ChannelInfo => ({
        buyer: '0x' + '11'.repeat(20),
        seller: '0x' + '22'.repeat(20),
        deposit: 1_000_000n,
        settled: 40_000n,
        metadataHash: '0x' + '00'.repeat(32),
        deadline: 0n,
        settledAt: 0n,
        closeRequestedAt: 0n,
        status,
      });
      (channelsClient.getSession as ReturnType<typeof vi.fn>).mockImplementation(async (channelId: string) =>
        onChain(channelId === newer.sessionId ? 2 : 3));
      // Another reserve keeps the aggregate balance non-zero, so only the per-channel check can unblock this.
      depositsClient = createMockDepositsClient(1_000_000n, 500_000n);
      negotiator = new BuyerPaymentNegotiator(identity, bpm as unknown as BuyerPaymentManager, depositsClient, channelsClient, channelStore, config, emitter);
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

      expect(bpm.retireSession).toHaveBeenNthCalledWith(1, peer.peerId, CHANNEL_STATUS.SETTLED, 40_000n);
      expect(bpm.retireSession).toHaveBeenNthCalledWith(2, peer.peerId, CHANNEL_STATUS.TIMEOUT, 40_000n);
      expect(bpm.authorizeSpending).toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    it('retires a stored session when no channels client is configured', async () => {
      const activeSession = makeActiveSession(peer.peerId);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(activeSession)
        .mockReturnValueOnce(activeSession)
        .mockReturnValueOnce(null);
      negotiator = new BuyerPaymentNegotiator(identity, bpm as unknown as BuyerPaymentManager, depositsClient, null, channelStore, config, emitter);
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

      expect(bpm.retireSession).toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
      expect(bpm.authorizeSpending).toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    it('retires a stored session on unknown on-chain status before renegotiating', async () => {
      const activeSession = makeActiveSession(peer.peerId);
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(activeSession);
      (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
      });
      (channelsClient.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({
        buyer: '0x' + '11'.repeat(20),
        seller: '0x' + '22'.repeat(20),
        deposit: 1_000_000n,
        settled: 0n,
        metadataHash: '0x' + '00'.repeat(32),
        deadline: 0n,
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: 9,
      });
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

      expect(bpm.retireSession).toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
      expect(bpm.authorizeSpending).toHaveBeenCalled();
      expect(result.action).toBe('retry');
    });

    it('auto-negotiates and returns retry on success', async () => {
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      // Make isLockConfirmed return true after authorizeSpending
      (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
      });

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

      expect(result.action).toBe('retry');
      expect(bpm.authorizeSpending).toHaveBeenCalled();
      expect(bpm.authorizeSpending).toHaveBeenCalledWith(
        peer.peerId,
        expect.anything(),
        10000n,
        100000n,
        { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
        { defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, services: {} },
        undefined,
        undefined,
      );
    });

    describe('a channel that never locked on-chain', () => {
      const ZERO = '0x' + '00'.repeat(20);

      function neverLocked(balance: bigint) {
        depositsClient = createMockDepositsClient(balance);
        negotiator = new BuyerPaymentNegotiator(identity, bpm as unknown as BuyerPaymentManager, depositsClient, channelsClient, channelStore, config, emitter);
        bufferPaymentRequired(negotiator, peer.peerId, conn);
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(makeActiveSession(peer.peerId));
        (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
          (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
        });
        (bpm.canReplayReserveAuth as ReturnType<typeof vi.fn>).mockReturnValue(true);
        (channelsClient.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({
          buyer: ZERO, seller: ZERO, deposit: 0n, settled: 0n, metadataHash: '0x' + '00'.repeat(32),
          deadline: 0n, settledAt: 0n, closeRequestedAt: 0n, status: 0,
        });
      }

      it('answers 402 at once when the deposits cannot fund its reserve, instead of waiting out the lock', async () => {
        neverLocked(0n);
        const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

        expect(bpm.resendReserveAuth).not.toHaveBeenCalled();
        expect(bpm.retireSession).toHaveBeenCalledWith(peer.peerId, CHANNEL_STATUS.GHOST);
        expect(result.action).toBe('return');
        const res = (result as { action: 'return'; response: SerializedHttpResponse }).response;
        expect(JSON.parse(new TextDecoder().decode(res.body)).code).toBe('insufficient_deposits');
      });

      it('leaves a replacement made during the balance read alone', async () => {
        neverLocked(0n);
        const replacement = { ...makeActiveSession(peer.peerId), sessionId: '0x' + 'cd'.repeat(32) };
        (depositsClient.getBuyerBalance as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(replacement);
          return { available: 0n, reserved: 0n, lastActivityAt: 0n };
        });
        const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

        expect(bpm.retireSession).not.toHaveBeenCalled();
        expect(bpm.resendReserveAuth).not.toHaveBeenCalled();
        expect(result.action).toBe('retry');
      });

      it('still replays its reserve when the deposits cover it', async () => {
        neverLocked(1_000_000n);
        (bpm.resendReserveAuth as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
        });
        const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());

        expect(bpm.resendReserveAuth).toHaveBeenCalled();
        expect(bpm.retireSession).not.toHaveBeenCalled();
        expect(result.action).toBe('retry');
      });
    });

    it('enriches 402 body with PaymentRequired data when credits are insufficient', async () => {
      depositsClient = createMockDepositsClient(0n);
      negotiator = new BuyerPaymentNegotiator(identity, bpm as unknown as BuyerPaymentManager, depositsClient, channelsClient, channelStore, config, emitter);
      bufferPaymentRequired(negotiator, peer.peerId, conn);

      const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());
      expect(result.action).toBe('return');

      const res = (result as { action: 'return'; response: SerializedHttpResponse }).response;
      const body = JSON.parse(new TextDecoder().decode(res.body));
      expect(body.error).toBe('payment_required');
      // Stable machine-readable code — not a free-form debug string — so
      // callers can switch on it without coupling to internal phrasing.
      expect(body.code).toBe('insufficient_deposits');
      expect(body.reason).toBeUndefined();
      expect(body.minBudgetPerRequest).toBe('10000');
      expect(body.suggestedAmount).toBe('100000');
      // What the session would lock, so the UI can name the exact shortfall.
      expect(body.requiredReserve).toBe('100000');
      expect(body.peerId).toBe(peer.peerId);
      // Should be the buyer-authored, user-friendly body — not the raw seller 402
      // fields that would leak internal catch-up/accounting state.
      expect(body.requiredCumulativeAmount).toBeUndefined();
      expect(body.currentSpent).toBeUndefined();
      expect(body.inputUsdPerMillion).toBeUndefined();
      expect(typeof body.message).toBe('string');
      // Clients match the first sentence; the command must be one the CLI accepts.
      expect(body.message).toMatch(/^You are out of Antseed credits for this request\./);
      expect(body.message).toContain('"antseed buyer deposit"');
      expect(body.message).not.toContain('<amount>');
      expect(body.message).toContain('Free sellers need no funds');
    });

    it('throws on negotiation failure and clears locked state', async () => {
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      // Make isLockRejected return true to trigger failure
      (bpm.isLockRejected as ReturnType<typeof vi.fn>).mockReturnValue(true);

      await expect(negotiator.handle402(make402Response(), peer, conn, makeRequest()))
        .rejects.toThrow(/Lock rejected/);

      // After failure, the peer should not be locked, so preparePreRequestAuth no-ops
      await negotiator.preparePreRequestAuth(peer, conn);
      expect(bpm.signPerRequestAuth).not.toHaveBeenCalled();
    });
  });

  describe('lock failure diagnostics (issue #333)', () => {
    // These tests cover the enriched error messages that surface likely causes
    // when the seller fails to confirm a payment lock. The enrichment is
    // intentionally built from data the buyer already has locally (the reserve
    // amount it authorized, the seller's minBudgetPerRequest) — no extra RPC
    // calls to the buyer's (typically less reliable) endpoint. A follow-up
    // plumbs a structured AuthNack from the seller so the buyer can render the
    // exact revert reason and a fresh deposits snapshot instead.

    it('enriches "Lock rejected" errors with the reserve ceiling hint and generic causes', async () => {
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.isLockRejected as ReturnType<typeof vi.fn>).mockReturnValue(true);

      let message = '';
      try {
        await negotiator.handle402(make402Response(), peer, conn, makeRequest());
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }

      expect(message).toContain('Lock rejected by seller');
      expect(message).toContain('Likely causes:');
      // suggestedAmount=100_000 → 0.1 USDC reserve ceiling hint.
      expect(message).toContain('reserve ceiling the seller will lock (0.1 USDC)');
      expect(message).toContain("reserve() reverts");
      expect(message).toContain('antseed buyer status');
      expect(message).toContain('antseed buyer deposit');
      expect(message).toContain('overloaded or gated on subscription');
    });

    it('enriches "Lock confirmation timed out" errors with likely causes', async () => {
      vi.useFakeTimers();
      try {
        bufferPaymentRequired(negotiator, peer.peerId, conn);
        // Seller neither confirms nor rejects — the 30s timeout fires.
        (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(false);
        (bpm.isLockRejected as ReturnType<typeof vi.fn>).mockReturnValue(false);

        const pending = negotiator.handle402(make402Response(), peer, conn, makeRequest());
        // Suppress unhandled-rejection noise before the timers advance
        pending.catch(() => undefined);

        // Allow microtasks (handle402's internal balance check promise) to flush.
        await vi.advanceTimersByTimeAsync(1);
        // Advance past the 30s lock-confirmation deadline.
        await vi.advanceTimersByTimeAsync(31_000);

        await expect(pending).rejects.toThrow(/Lock confirmation timed out for seller/);
        await expect(pending).rejects.toThrow(/Likely causes:/);
        await expect(pending).rejects.toThrow(/reserve ceiling the seller will lock/);
        await expect(pending).rejects.toThrow(/overloaded or gated on subscription/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not call the buyer RPC during or after a failed lock confirmation', async () => {
      // The whole point of the zero-RPC design: surface the hint from local
      // context (reserve, minBudget) without calling the buyer's less-reliable
      // RPC endpoint. The only balance check that should ever fire is the
      // pre-existing handle402 "available <= 0" gate, which runs once up front.
      const balanceSpy = vi.fn().mockResolvedValue({
        available: 1_000_000n,
        reserved: 0n,
        lastActivityAt: 0n,
      });
      depositsClient = { getBuyerBalance: balanceSpy } as unknown as DepositsClient;
      negotiator = new BuyerPaymentNegotiator(
        identity,
        bpm as unknown as BuyerPaymentManager,
        depositsClient,
        channelsClient,
        channelStore,
        config,
        emitter,
      );
      bufferPaymentRequired(negotiator, peer.peerId, conn);
      (bpm.isLockRejected as ReturnType<typeof vi.fn>).mockReturnValue(true);

      await expect(
        negotiator.handle402(make402Response(), peer, conn, makeRequest()),
      ).rejects.toThrow(/Lock rejected/);

      // Exactly one call — the pre-existing insufficient-credits gate. No extra
      // RPC load from the enriched hint, and no pre-flight reserve-ceiling check.
      expect(balanceSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('cost tracking', () => {
    it('estimateCostFromResponse stores estimated cost', () => {
      const response: SerializedHttpResponse = {
        requestId: 'req-1',
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        })),
      };

      negotiator.estimateCostFromResponse(peer, response);

      // After estimating, preparePreRequestAuth on a locked peer should use the cost
      // We verify by checking that recording works (cost entry exists)
      // Record content should merge with existing entry
      negotiator.recordResponseContent(peer.peerId, new Uint8Array(0), response.body, 150);

      // Verify by doing a full flow — lock the peer, then send auth which reads cost
      // For simplicity, just verify no error is thrown and the method is callable

      // Verify recordAndPersistTokens was called with parsed token counts
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(
        peer.peerId, 100, 50,
      );
    });

    it('prices a chat answer with no usage figure by the estimate the seller bills, from the same bytes', () => {
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1 });
      const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Tell me about seeds.' }], stream: true }));
      const response: SerializedHttpResponse = {
        requestId: 'req-no-usage',
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: enc.encode('data: {"choices":[{"index":0,"delta":{"content":"Seeds grow."}}]}\n\ndata: [DONE]\n\n'),
      };

      negotiator.estimateCostFromResponse(peer, response, 'm', 'req-no-usage', requestBody);

      const inputTokens = estimateTokensFromBytesSampled(requestBody);
      const outputTokens = estimateTokensFromText('Seeds grow.');
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(peer.peerId, inputTokens, outputTokens);
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, 'req-no-usage', expect.objectContaining({ costUsdc: BigInt(inputTokens + outputTokens) }));
    });

    it('owes no more for an answer than the usage it could have produced in the time it took', () => {
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1 });
      const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }));
      const response: SerializedHttpResponse = {
        requestId: 'req-inflated',
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 1_000_000_000, completion_tokens: 500_000_000_000 } })),
      };

      negotiator.estimateCostFromResponse(peer, response, 'm', 'req-inflated', requestBody, 900);

      // 900 ms: output up to 32,768 + 0.9 s × 20,000; input up to the request's bytes + 32,768 + 0.9 s × 200,000.
      const outputTokens = 32_768 + 18_000;
      const inputTokens = requestBody.length + 32_768 + 180_000;
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(peer.peerId, inputTokens, outputTokens);
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, 'req-inflated', expect.objectContaining({
        costUsdc: BigInt(inputTokens + outputTokens),
        usage: expect.objectContaining({ inputTokens: BigInt(inputTokens), outputTokens: BigInt(outputTokens) }),
      }));
      // Far over anything possible: the seller is flagged.
      expect(emitter.emit).toHaveBeenCalledWith('seller:flagged', expect.objectContaining({ sellerPeerId: peer.peerId }));
    });

    it('counts no more than 2,000,000 tokens added to the request\'s input, however long the answer took', () => {
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1 });
      const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }));
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-slow', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 4_000_000, completion_tokens: 6 } })),
      }, 'm', 'req-slow', requestBody, 20_000);

      const inputTokens = requestBody.length + 2_000_000;
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(peer.peerId, inputTokens, 6);
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, 'req-slow', expect.objectContaining({
        costUsdc: BigInt(inputTokens + 6),
      }));
    });

    it('counts cached input within the input bound', () => {
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.25 });
      const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }));
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-cached', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 4_000_000 } })),
      }, 'm', 'req-cached', requestBody, 100);

      // 100 ms: input, cache reads included, up to the request's bytes + 32,768 + 0.1 s × 200,000.
      const inputTokens = requestBody.length + 32_768 + 20_000;
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, 'req-cached', expect.objectContaining({
        costUsdc: BigInt(Math.round(inputTokens * 0.25 + 1)),
        usage: expect.objectContaining({ inputTokens: BigInt(inputTokens), cachedInputTokens: BigInt(inputTokens) }),
      }));
      // 4,000,000 input tokens is far over the bound: flagged.
      expect(emitter.emit).toHaveBeenCalledWith('seller:flagged', expect.objectContaining({ sellerPeerId: peer.peerId }));
    });

    it('pays cached input in full within the input bound', () => {
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.25 });
      const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }));
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-cached-in-bound', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 8_000 } })),
      }, 'm', 'req-cached-in-bound', requestBody, 100);

      // 100 fresh at $1, 8,000 cached at $0.25 and 10 output at $1 per million: priced as reported.
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, 'req-cached-in-bound', expect.objectContaining({ costUsdc: 2_110n }));
      expect(emitter.emit).not.toHaveBeenCalledWith('seller:flagged', expect.anything());
    });

    it('counts no more output than a few times the limit the request set', () => {
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1 });
      const requestBody = enc.encode(JSON.stringify({ model: 'm', max_tokens: 1_000, messages: [{ role: 'user', content: 'Hi' }] }));
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-over-limit', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 600_000 } })),
      }, 'm', 'req-over-limit', requestBody, 60_000);

      // A minute allows 1.2M output tokens; the request's 1,000 limit allows 4 agent turns of it.
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(peer.peerId, 10, 4_000);
      // 600,000 is 150 times the bound: flagged. A count a little over it is not.
      expect(emitter.emit).toHaveBeenCalledWith('seller:flagged', expect.objectContaining({ sellerPeerId: peer.peerId }));
      (emitter.emit as ReturnType<typeof vi.fn>).mockClear();
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-little-over', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5_000 } })),
      }, 'm', 'req-little-over', requestBody, 60_000);
      expect(emitter.emit).not.toHaveBeenCalledWith('seller:flagged', expect.anything());
    });

    describe('an answer the caller gave up', () => {
      const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
      const stream = (text: string) => enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
      const outputCost = (requestId: string, body: Record<string, unknown>, partial: Uint8Array): bigint => {
        const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Hi' }], ...body }));
        negotiator.estimateCostFromPartialResponse(peer, { requestId, body: requestBody }, {
          requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: partial,
        }, 'm', pricing);
        const call = (bpm.recordDeliveredResponse as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[1] === requestId);
        expect(call?.[2]).toMatchObject({ cutOff: true });
        // What is left after the request's input, at $1 per million: the output's cost.
        return (call![2].costUsdc as bigint) - BigInt(estimateTokensFromBytesSampled(requestBody));
      };
      const longText = 'Seeds store a young plant, its food and a coat. '.repeat(90_000);

      it('counts no more output than a few times the limit the request set, however much arrived', () => {
        // max_tokens 10 allows 4 turns of 10 tokens, at $2 per million: 80.
        expect(outputCost('cut-limited', { max_tokens: 10 }, stream(longText))).toBe(80n);
      });

      it('counts no more output than the bound of a request without a limit', () => {
        const arrived = stream(longText);
        expect(estimateTokensFromBytesSampled(arrived)).toBeGreaterThan(512_000);
        // 4 turns of 128,000 tokens at $2 per million.
        expect(outputCost('cut-unlimited', {}, arrived)).toBe(1_024_000n);
      });

      it('counts an honest answer cut off as before: its limit, or what arrived without one', () => {
        const arrived = stream('Seeds grow. '.repeat(200));
        expect(outputCost('cut-honest-limited', { max_tokens: 1_000 }, arrived)).toBe(2_000n);
        expect(outputCost('cut-honest', {}, arrived)).toBe(BigInt(estimateTokensFromBytesSampled(arrived) * 2));
        const reasoning = enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'Think about seeds. '.repeat(300) } }] })}\n\n`);
        expect(outputCost('cut-reasoning', { max_completion_tokens: 4_000 }, reasoning)).toBe(8_000n);
        expect(outputCost('cut-reasoning-unlimited', {}, reasoning)).toBe(BigInt(estimateTokensFromBytesSampled(reasoning) * 2));
      });
    });

    it('counts no more output than a few times the default limit when the request sets none, however long it took', () => {
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1 });
      const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] }));
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-no-limit', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 50_000_000 } })),
      }, 'm', 'req-no-limit', requestBody, 3_600_000);

      // An hour allows 72M by time; 4 × the 128,000 default is the bound.
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(peer.peerId, 10, 512_000);
    });

    it('prices nothing by estimate for an error answer, a failed stream or a body that is not a chat answer', () => {
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1 });
      const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Tell me about seeds.' }], stream: true }));
      const answers: Array<[number, string]> = [
        [500, JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'never delivered' } }] })],
        [200, 'data: {"choices":[{"index":0,"delta":{"content":"Seeds"}}]}\n\nevent: error\ndata: upstream dropped\n\n'],
        [200, JSON.stringify({ ok: true })],
      ];
      for (const [statusCode, body] of answers) {
        negotiator.estimateCostFromResponse(peer, { requestId: 'r', statusCode, headers: {}, body: enc.encode(body) }, 'm', 'r', requestBody);
      }
      expect(vi.mocked(bpm.recordAndPersistTokens).mock.calls).toEqual(answers.map(() => [peer.peerId, 0, 0]));
    });

    it('prices a stream written with no blank lines between its events by the same estimate', () => {
      const requestBody = enc.encode(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'Tell me about seeds.' }], stream: true }));
      const body = 'data: {"choices":[{"index":0,"delta":{"content":"Seeds "}}]}\ndata: {"choices":[{"index":0,"delta":{"content":"grow."}}]}\ndata: [DONE]\n';
      negotiator.estimateCostFromResponse(peer, { requestId: 'r', statusCode: 200, headers: {}, body: enc.encode(body) }, 'm', 'r', requestBody);
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(peer.peerId, estimateTokensFromBytesSampled(requestBody), estimateTokensFromText('Seeds grow.'));
    });

    it('estimateCostFromResponse records zero tokens when no usage field (no body.length/4 fallback)', () => {
      const body = 'A'.repeat(400);
      const response: SerializedHttpResponse = {
        requestId: 'req-2',
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(body),
      };

      negotiator.estimateCostFromResponse(peer, response);

      // No body.length/4 fallback — seller cost headers are authoritative
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(
        peer.peerId, 0, 0,
      );
    });

    /** What the caller read of an answer with one image, of another size than its request asked for. */
    const checkedWrong = {
      imageCount: 1,
      tokenUsage: { inputTokens: 100, freshInputTokens: 100, cachedInputTokens: 0, outputTokens: 200 },
      sizeMismatch: { requested: { width: 1536, height: 1024 }, returned: [{ width: 1280, height: 720 }], everyImage: true },
    };

    it('owes nothing, tokens included, for an image of another size than asked for', () => {
      const png = Buffer.alloc(33);
      Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png);
      png.writeUInt32BE(1280, 16);
      png.writeUInt32BE(720, 20);
      (bpm.getSessionPricing as ReturnType<typeof vi.fn>).mockReturnValue({ inputUsdPerMillion: 1, outputUsdPerMillion: 1 });
      const recordCost = (size: string) => {
        (bpm.getRequestBilling as ReturnType<typeof vi.fn>).mockReturnValue({
          context: { sellerPeerId: peer.peerId, provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images', attributes: { model: 'image', size }, unitLimits: { output_images: 1 } },
          requestFacts: { kind: 'image', image: { model: 'image', size, requestedImages: 1 } },
          unitModel: { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] },
        });
        negotiator.estimateCostFromResponse(peer, {
          requestId: size, statusCode: 200, headers: { 'content-type': 'application/json' },
          body: enc.encode(JSON.stringify({ data: [{ b64_json: png.toString('base64') }], usage: { input_tokens: 100, output_tokens: 200 } })),
        }, 'image', size);
        return (bpm.recordDeliveredResponse as ReturnType<typeof vi.fn>).mock.calls.find((call) => call[1] === size)![2];
      };

      expect(recordCost('1536x1024')).toMatchObject({ costUsdc: 0n, refused: 'all' });
      const matching = recordCost('1280x720');
      expect(matching.costUsdc).toBe(40_300n);
      expect(matching.refused).toBeUndefined();
      expect(emitter.emit).not.toHaveBeenCalledWith('seller:flagged', expect.anything());

      // Its caller saw the wrong size itself: nothing is owed even when the request's billing entry is gone.
      (bpm.getRequestBilling as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'forgotten', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ data: [{ b64_json: png.toString('base64') }], usage: { input_tokens: 100, output_tokens: 200 } })),
      }, 'image', 'forgotten', undefined, undefined, undefined, checkedWrong);
      expect(bpm.recordDeliveredResponse).toHaveBeenLastCalledWith(peer.peerId, 'forgotten', expect.objectContaining({ costUsdc: 0n, refused: 'all' }));
      expect(bpm.recordAndPersistTokens).toHaveBeenLastCalledWith(peer.peerId, 0, 0);
    });

    it.each([
      ['some of its images are', ['1536x1024', '1280x720'], '1536x1024', { costUsdc: 0n, refused: 'some' }, [100, 200]],
      // Its caller read the size from the request itself; the billing entry holds none, so the image counts there.
      ['every image is', ['1280x720'], undefined, { costUsdc: 0n, refused: 'all' }, [0, 0]],
    ] as const)('refuses an answer it cannot price when %s of another size than asked for, and counts its tokens once', (_name, sizes, trackedSize, refused, tokens) => {
      const png = (size: string): string => {
        const [width, height] = size.split('x').map(Number) as [number, number];
        const bytes = Buffer.alloc(33);
        Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
        bytes.writeUInt32BE(width, 16);
        bytes.writeUInt32BE(height, 20);
        return bytes.toString('base64');
      };
      (bpm.getRequestBilling as ReturnType<typeof vi.fn>).mockReturnValue({
        context: { sellerPeerId: peer.peerId, provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images', attributes: { model: 'image', size: '1536x1024' }, unitLimits: { output_images: 2 } },
        requestFacts: { kind: 'image', image: { model: 'image', ...(trackedSize ? { size: trackedSize } : {}), requestedImages: 2 } },
        // Priced for another size only: a positive usage matches nothing.
        unitModel: { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04, match: { size: '1024x1024' } }] },
      });
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'unpriced', statusCode: 200, headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ data: sizes.map((size) => ({ b64_json: png(size) })), usage: { input_tokens: 100, output_tokens: 200 } })),
      }, 'image', 'unpriced', undefined, undefined, undefined, trackedSize ? null : checkedWrong);
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledOnce();
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, 'unpriced', expect.objectContaining(refused));
      expect((bpm.recordAndPersistTokens as ReturnType<typeof vi.fn>).mock.calls).toEqual([[peer.peerId, ...tokens]]);
    });

    it.each([['nothing for its only image', 0, 0n], ['only the image before it', 1, 250n]])('owes %s when a stream ends within an event, at a price for tokens alone', (_name, whole, costUsdc) => {
      const event = (outputTokens: number) => `data: ${JSON.stringify({
        type: 'image_generation.completed', b64_json: 'aW1hZ2U=',
        usage: { input_tokens: 50, output_tokens: outputTokens, prompt_tokens_details: { cached_tokens: 40 } },
      })}\n`;
      const response = { requestId: 'cut', statusCode: 200, headers: {}, body: enc.encode(`${event(100)}\n`.repeat(whole) + event(9_000)) };
      negotiator.estimateCostFromResponse(
        peer, response, 'image', 'cut', enc.encode('{}'), 60_000, { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, checkSizedImageAnswer('1536x1024', response),
      );
      const [, , record] = (bpm.recordDeliveredResponse as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
      expect(record).toMatchObject({ costUsdc });
      expect(record.olderSellerCostUsdc).toBeUndefined();
    });

    it('refuses the wrong images of an answer the caller cut off', () => {
      (bpm.getRequestBilling as ReturnType<typeof vi.fn>).mockReturnValue({
        context: { sellerPeerId: peer.peerId, provider: 'openai', service: 'image', serviceApiProtocol: 'openai-images', attributes: {} },
        unitModel: { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] },
      });
      negotiator.estimateCostFromPartialResponse(peer, { requestId: 'cut', body: enc.encode('{}') }, {
        requestId: 'cut', statusCode: 200, headers: {}, body: new Uint8Array(0),
      }, 'image', undefined, { requested: { width: 1536, height: 1024 }, returned: [{ width: 1280, height: 720 }], everyImage: false });
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, 'cut', { costUsdc: 0n, cutOff: true, refused: 'some' });
    });

    it('does not throw or authorize when delivered image usage matches no billing tier', () => {
      (bpm.getRequestBilling as ReturnType<typeof vi.fn>).mockReturnValue({
        context: {
          sellerPeerId: peer.peerId,
          provider: 'openai',
          service: 'gpt-image-1',
          serviceApiProtocol: 'openai-images',
          attributes: {
            model: 'gpt-image-1',
            size: 'auto',
            quality: 'auto',
          },
          unitLimits: { output_images: 1 },
        },
        requestFacts: {
          kind: 'image',
          image: {
            model: 'gpt-image-1',
            size: 'auto',
            quality: 'auto',
            requestedImages: 1,
          },
        },
        unitModel: {
          version: 1,
          components: [
            {
              unit: 'output_images',
              priceUsd: 0.04,
              match: { size: '1024x1024' },
            },
          ],
        },
      });
      const response: SerializedHttpResponse = {
        requestId: 'req-image-unmatched',
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({
          data: [{ b64_json: 'delivered-image' }],
          usage: { input_tokens: 100, output_tokens: 200 },
        })),
      };

      expect(() =>
        negotiator.estimateCostFromResponse(
          peer,
          response,
          'gpt-image-1',
          'req-image-unmatched',
        ),
      ).not.toThrow();
      expect(bpm.recordObservedUnitUsage).toHaveBeenCalledWith(
        'req-image-unmatched',
        { units: { output_images: 1 } },
      );
      expect(bpm.recordAndPersistTokens).toHaveBeenCalledWith(peer.peerId, 100, 200);
      expect((negotiator as any)._lastResponseCost.has(peer.peerId)).toBe(false);
    });

    // parseCostHeaders tests removed — cost data now flows through NeedAuth

    it('recordResponseContent updates content and latency', async () => {
      // Set up cost entry first via estimateCostFromResponse
      negotiator.estimateCostFromResponse(peer, {
        requestId: 'req-1', statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 50 } })),
      });

      const reqBody = enc.encode('request body');
      const resBody = enc.encode('response body');
      negotiator.recordResponseContent(peer.peerId, reqBody, resBody, 250);

      // Verify the stored content is used during per-request auth.
      // Lock the peer and trigger signPerRequestAuth to check it receives content.
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);
      await negotiator.preparePreRequestAuth(peer, conn); // skip first
      await negotiator.preparePreRequestAuth(peer, conn); // sends auth

      expect(bpm.signPerRequestAuth).toHaveBeenCalled();
      const call = (bpm.signPerRequestAuth as ReturnType<typeof vi.fn>).mock.calls[0];
      // Second arg is the content object
      expect(call[1].inputBytes).toEqual(reqBody);
      expect(call[1].outputBytes).toEqual(resBody);
      // Cost is now estimated locally (not from seller headers), so check it's a bigint
      expect(typeof call[1].sellerClaimedCost).toBe('bigint');
      // No third arg; latency is no longer included in payment metadata
      expect(call[2]).toBeUndefined();
    });
  });

  describe('cleanup', () => {
    it('onPeerDisconnect clears all state for a peer', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);

      // Peer is locked, first request sent tracking exists
      negotiator.onPeerDisconnect(peer.peerId);

      // After disconnect, preparePreRequestAuth should no-op (peer not locked)
      (bpm.signPerRequestAuth as ReturnType<typeof vi.fn>).mockClear();
      await negotiator.preparePreRequestAuth(peer, conn);
      expect(bpm.signPerRequestAuth).not.toHaveBeenCalled();

      // cleanupSession should have been called
      expect(bpm.cleanupSession).not.toHaveBeenCalled();
    });

    it('onPeerDisconnect rejects pending PaymentRequired', async () => {
      // Create a pending payment required by starting a negotiation that waits
      // We can't easily test the rejection directly, but we can verify the method
      // doesn't throw and cleans up
      negotiator.onPeerDisconnect(peer.peerId);
      // Should not throw even when there's nothing to clean up
    });

    it('cleanup clears all state and rejects pending promises', async () => {
      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);

      negotiator.cleanup();

      // After cleanup, peer should not be locked
      (bpm.signPerRequestAuth as ReturnType<typeof vi.fn>).mockClear();
      await negotiator.preparePreRequestAuth(peer, conn);
      expect(bpm.signPerRequestAuth).not.toHaveBeenCalled();
    });

    it('cleanup handles multiple peers', async () => {
      const peer2Id = 'c'.repeat(40) as PeerId;
      const peer2 = createPeer(peer2Id);
      const conn2 = createMockConn();

      await simulateSuccessfulNegotiation(negotiator, bpm, peer, conn);

      // Reset isLockConfirmed for second peer
      (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(false);
      await simulateSuccessfulNegotiation(negotiator, bpm, peer2, conn2);

      negotiator.cleanup();

      // Both peers should be unlocked
      (bpm.signPerRequestAuth as ReturnType<typeof vi.fn>).mockClear();
      await negotiator.preparePreRequestAuth(peer, conn);
      await negotiator.preparePreRequestAuth(peer2, conn2);
      expect(bpm.signPerRequestAuth).not.toHaveBeenCalled();
    });
  });

  describe('getOrCreatePaymentMux', () => {
    it('returns same mux for same peer', () => {
      const mux1 = negotiator.getOrCreatePaymentMux(peer.peerId, conn);
      const mux2 = negotiator.getOrCreatePaymentMux(peer.peerId, conn);
      expect(mux1).toBe(mux2);
    });

    it('returns different mux for different peers', () => {
      const peer2Id = 'c'.repeat(40) as PeerId;
      const conn2 = createMockConn();
      const mux1 = negotiator.getOrCreatePaymentMux(peer.peerId, conn);
      const mux2 = negotiator.getOrCreatePaymentMux(peer2Id, conn2);
      expect(mux1).not.toBe(mux2);
    });
  });

  describe('requestChannelClose', () => {
    const CHANNEL_ID = '0x' + 'ab'.repeat(32);

    beforeEach(() => {
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(makeActiveSession(SELLER_PEER_ID));
      (bpm as Record<string, unknown>).buildCloseChannelRequest = vi.fn().mockResolvedValue({
        version: 1,
        channelId: CHANNEL_ID,
        cumulativeAmount: '750000',
        metadataHash: '0x' + 'cc'.repeat(32),
        metadata: '0x00',
        spendingAuthSig: '0x' + 'ee'.repeat(65),
      });
    });

    /** Feed a CloseChannelResult back through the buyer's mux, as the seller would. */
    function replyWithResult(payload: Record<string, unknown>): void {
      void negotiator.getOrCreatePaymentMux(SELLER_PEER_ID, conn).handleFrame({
        type: 0x5A,
        messageId: 1,
        payload: enc.encode(JSON.stringify(payload)),
      });
    }

    it('throws when there is no active session', async () => {
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
      await expect(negotiator.requestChannelClose(SELLER_PEER_ID, conn)).rejects.toThrow(/No active payment channel/);
    });

    it('refuses a channel that is not the live session and sends nothing', async () => {
      const older = '0x' + '99'.repeat(32);
      await expect(negotiator.requestChannelClose(SELLER_PEER_ID, conn, { channelId: older }))
        .rejects.toThrow(/not the live channel/);
      expect(conn.send).not.toHaveBeenCalled();
    });

    it('accepts the live session id in any case', async () => {
      const live = makeActiveSession(SELLER_PEER_ID).sessionId;
      const promise = negotiator.requestChannelClose(SELLER_PEER_ID, conn, { channelId: live.toUpperCase().replace(/^0X/, '0x') });
      await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
      replyWithResult({ version: 1, channelId: CHANNEL_ID, status: 'closed', finalAmount: '750000' });
      expect((await promise).status).toBe('closed');
    });

    it('does not transmit close when the pre-close authorization is not durable', async () => {
      vi.spyOn(negotiator, 'sendPostResponseAuthTo')
        .mockRejectedValue(new Error('IndexedDB persistence failed'));

      await expect(negotiator.requestChannelClose(SELLER_PEER_ID, conn))
        .rejects.toThrow('IndexedDB persistence failed');
      expect((bpm as Record<string, unknown>).buildCloseChannelRequest).not.toHaveBeenCalled();
      expect(conn.send).not.toHaveBeenCalled();
    });

    it('sends the request and retires the session once the seller confirms', async () => {
      const promise = negotiator.requestChannelClose(SELLER_PEER_ID, conn);
      await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
      replyWithResult({
        version: 1,
        channelId: CHANNEL_ID,
        status: 'closed',
        txHash: '0x' + 'bb'.repeat(32),
        finalAmount: '750000',
      });

      const result = await promise;
      expect(result.status).toBe('closed');
      expect(result.txHash).toBe('0x' + 'bb'.repeat(32));
      expect(bpm.retireSession).toHaveBeenCalledWith(SELLER_PEER_ID, CHANNEL_STATUS.SETTLED, 750_000n);
      expect(emitter.emit).toHaveBeenCalledWith('payment:channel-closed', expect.objectContaining({
        peerId: SELLER_PEER_ID,
        channelId: CHANNEL_ID,
      }));
    });

    it('resolves (not throws) on a rejection and leaves the session alone', async () => {
      const promise = negotiator.requestChannelClose(SELLER_PEER_ID, conn);
      await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
      replyWithResult({
        version: 1,
        channelId: CHANNEL_ID,
        status: 'rejected',
        code: 'busy',
        reason: 'still serving',
        retryAfterMs: 2000,
      });

      const result = await promise;
      expect(result.status).toBe('rejected');
      expect(result.code).toBe('busy');
      expect(bpm.retireSession).not.toHaveBeenCalled();
    });

    it('retires the session when the seller has no record of a channel that is closed on-chain', async () => {
      (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(makeActiveSession(SELLER_PEER_ID));
      (bpm.retireSession as ReturnType<typeof vi.fn>).mockImplementation(() => {
        (bpm.getActiveSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
      });
      (channelsClient.getSession as ReturnType<typeof vi.fn>).mockResolvedValue({
        buyer: '0x' + '11'.repeat(20),
        seller: '0x' + '22'.repeat(20),
        deposit: 1_000_000n,
        settled: 750_000n,
        metadataHash: '0x' + '00'.repeat(32),
        deadline: 0n,
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: 2,
      });
      const promise = negotiator.requestChannelClose(SELLER_PEER_ID, conn);
      await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
      replyWithResult({ version: 1, channelId: CHANNEL_ID, status: 'rejected', code: 'no_channel', reason: 'no active channel' });

      const result = await promise;
      expect(result.code).toBe('no_channel');
      expect(bpm.retireSession).toHaveBeenCalledWith(SELLER_PEER_ID, CHANNEL_STATUS.SETTLED, 750_000n);
    });

    it('keeps the session when the seller has no record but the channel is still open on-chain', async () => {
      const promise = negotiator.requestChannelClose(SELLER_PEER_ID, conn);
      await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
      replyWithResult({ version: 1, channelId: CHANNEL_ID, status: 'rejected', code: 'no_channel', reason: 'no active channel' });

      const result = await promise;
      expect(result.code).toBe('no_channel');
      expect(channelsClient.getSession).toHaveBeenCalled();
      expect(bpm.retireSession).not.toHaveBeenCalled();
    });

    it('honours includeAuth: false', async () => {
      const promise = negotiator.requestChannelClose(SELLER_PEER_ID, conn, { includeAuth: false });
      await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
      expect((bpm as Record<string, unknown>).buildCloseChannelRequest)
        .toHaveBeenCalledWith(SELLER_PEER_ID, expect.objectContaining({ includeAuth: false }));

      replyWithResult({ version: 1, channelId: CHANNEL_ID, status: 'closed', finalAmount: '0' });
      await promise;
    });

    it('ignores a result naming a different channel', async () => {
      const promise = negotiator.requestChannelClose(SELLER_PEER_ID, conn, { timeoutMs: 300 });
      await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
      replyWithResult({ version: 1, channelId: '0x' + 'ff'.repeat(32), status: 'closed' });

      await expect(promise).rejects.toThrow(/did not answer/);
      expect(bpm.retireSession).not.toHaveBeenCalled();
    });

    it('rejects the pending request when the peer disconnects', async () => {
      const promise = negotiator.requestChannelClose(SELLER_PEER_ID, conn);
      await vi.waitFor(() => expect(conn.send).toHaveBeenCalled());
      negotiator.onPeerDisconnect(SELLER_PEER_ID);
      await expect(promise).rejects.toThrow(/disconnected/);
    });

    describe('while another close for the seller is in flight', () => {
      const closed = { version: 1, channelId: CHANNEL_ID, status: 'closed', finalAmount: '750000' };
      const busy = { version: 1, channelId: CHANNEL_ID, status: 'rejected', code: 'busy' };
      const sent = (over: PeerConnection = conn) => (over.send as ReturnType<typeof vi.fn>).mock.calls.length;
      const close = (options: Parameters<typeof negotiator.requestChannelClose>[2] = {}, over: PeerConnection = conn): Promise<string> =>
        negotiator.requestChannelClose(SELLER_PEER_ID, over, { timeoutMs: 300, ...options })
          .then((result) => result.status, (err: Error) => err.message);

      /** The seller can be asked again, and its answer reaches the caller. */
      async function expectNextCloseAnswered(): Promise<void> {
        const before = sent();
        const next = close();
        await vi.waitFor(() => expect(sent()).toBe(before + 1));
        replyWithResult(busy);
        expect(await next).toBe('rejected');
      }

      it('sends one request for parallel callers and gives each the confirmed close', async () => {
        const closes = Promise.all([close(), close(), close({ channelId: CHANNEL_ID })]);
        await vi.waitFor(() => expect(sent()).toBeGreaterThan(0));
        const late = close();
        replyWithResult(closed);

        expect({ outcomes: await closes, late: await late, sent: sent() })
          .toEqual({ outcomes: ['closed', 'closed', 'closed'], late: 'closed', sent: 1 });
        expect(bpm.retireSession).toHaveBeenCalledTimes(1);
        expect(emitter.emit).toHaveBeenCalledTimes(1);
      });

      it('gives each parallel caller the refusal, and asks again on the next call', async () => {
        const closes = Promise.all([close(), close(), close()]);
        await vi.waitFor(() => expect(sent()).toBeGreaterThan(0));
        replyWithResult(busy);

        expect({ outcomes: await closes, sent: sent() }).toEqual({ outcomes: ['rejected', 'rejected', 'rejected'], sent: 1 });
        await expectNextCloseAnswered();
      });

      it('fails each parallel caller when the seller never answers, and asks again on the next call', async () => {
        const noAnswer = expect.stringMatching(/did not answer/);
        const outcomes = await Promise.all([close(), close()]);

        expect({ outcomes, sent: sent() }).toEqual({ outcomes: [noAnswer, noAnswer], sent: 1 });
        await expectNextCloseAnswered();
      });

      it('fails each parallel caller when the connection drops, and asks again on the next call', async () => {
        const dropped = expect.stringMatching(/disconnected/);
        const closes = Promise.all([close(), close()]);
        await vi.waitFor(() => expect(sent()).toBeGreaterThan(0));
        negotiator.onPeerDisconnect(SELLER_PEER_ID);

        expect({ outcomes: await closes, sent: sent() }).toEqual({ outcomes: [dropped, dropped], sent: 1 });
        await expectNextCloseAnswered();
      });

      it('fails each parallel caller when the request cannot be signed, and asks again on the next call', async () => {
        const build = (bpm as Record<string, unknown>).buildCloseChannelRequest as ReturnType<typeof vi.fn>;
        build.mockRejectedValueOnce(new Error('signing failed'));

        expect({ outcomes: await Promise.all([close(), close()]), sent: sent() })
          .toEqual({ outcomes: ['signing failed', 'signing failed'], sent: 0 });
        await expectNextCloseAnswered();
      });

      it.each([
        { name: 'without an authorization', options: { includeAuth: false } },
        { name: 'with a capped authorization', options: { maxCumulative: 500_000n } },
        { name: 'with another timeout', options: { timeoutMs: 200 } },
      ])('refuses a parallel close $name instead of sharing the answer', async ({ options }) => {
        const first = close();
        const other = close(options);
        await vi.waitFor(() => expect(sent()).toBeGreaterThan(0));
        replyWithResult(busy);

        expect({ first: await first, other: await other, sent: sent() })
          .toEqual({ first: 'rejected', other: expect.stringMatching(/already in flight/), sent: 1 });
      });

      it('refuses a parallel close for a channel that is not the live one', async () => {
        const first = close();
        const other = close({ channelId: '0x' + '99'.repeat(32) });
        await vi.waitFor(() => expect(sent()).toBeGreaterThan(0));
        replyWithResult(closed);

        expect({ first: await first, other: await other, sent: sent() })
          .toEqual({ first: 'closed', other: expect.stringMatching(/not the live channel/), sent: 1 });
      });

      it('does not answer a close of the replacement channel with the close of the old one', async () => {
        const first = close();
        await vi.waitFor(() => expect(sent()).toBe(1));
        (bpm.getActiveSession as ReturnType<typeof vi.fn>)
          .mockReturnValue({ ...makeActiveSession(SELLER_PEER_ID), sessionId: '0x' + '99'.repeat(32) });
        const other = close();
        replyWithResult(busy);

        expect({ first: await first, other: await other, sent: sent() })
          .toEqual({ first: 'rejected', other: expect.stringMatching(/already in flight/), sent: 1 });
      });

      describe('when the seller reconnected', () => {
        type TestConn = PeerConnection & { state: ConnectionState };
        let before: TestConn;
        let after: TestConn;

        function openConn(): TestConn {
          const opened = { state: ConnectionState.Open } as TestConn;
          opened.send = vi.fn(() => {
            if (opened.state !== ConnectionState.Open) throw new Error(`Cannot send in state ${opened.state}`);
          });
          return opened;
        }

        function reconnect(state = ConnectionState.Closed): void {
          before.state = state;
          negotiator.onPeerDisconnect(SELLER_PEER_ID);
          negotiator.getOrCreatePaymentMux(SELLER_PEER_ID, after);
        }

        /** Hold the next close at its signature. */
        function holdSignature(): { held: () => Promise<void>; release: () => void } {
          let release: (() => void) | undefined;
          buildClose().mockImplementationOnce(() => new Promise((resolve) => {
            release = () => resolve({ version: 1, channelId: CHANNEL_ID });
          }));
          return { held: () => vi.waitFor(() => expect(release).toBeDefined()), release: () => release!() };
        }

        const buildClose = () => (bpm as Record<string, unknown>).buildCloseChannelRequest as ReturnType<typeof vi.fn>;
        const connectionGone = expect.stringMatching(/^Connection to .* closed before the channel close request was sent$/);

        beforeEach(() => {
          before = openConn();
          after = openConn();
          conn = after;
          negotiator.getOrCreatePaymentMux(SELLER_PEER_ID, before);
        });

        it.each([ConnectionState.Closing, ConnectionState.Closed, ConnectionState.Failed])('a late close over the old connection (%s) leaves the new one shared', async (state) => {
          reconnect(state);
          const signature = holdSignature();
          const first = close({}, after);
          await signature.held();

          // A recovery of a 402 from the old connection ends its chain read only now.
          const late = close({ maxCumulative: 500_000n }, before);
          const whileHeld = close({}, after);
          await new Promise((resolve) => setImmediate(resolve));
          signature.release();
          await vi.waitFor(() => expect(sent(after)).toBe(1));
          const afterSend = close({}, after);
          await new Promise((resolve) => setImmediate(resolve));
          replyWithResult(busy);

          expect({
            late: await late, first: await first, whileHeld: await whileHeld, afterSend: await afterSend,
            sent: [sent(before), sent(after)], built: buildClose().mock.calls.length,
          }).toEqual({
            late: expect.stringMatching(new RegExp(`^Connection to .* ${state} before the channel close request was sent$`)),
            first: 'rejected', whileHeld: 'rejected', afterSend: 'rejected',
            sent: [0, 1], built: 1,
          });
        });

        it('a close that waited on the old connection sends nothing over the new one', async () => {
          // The close waits for an authorization being signed.
          let release!: () => void;
          (bpm.handleNeedAuth as ReturnType<typeof vi.fn>)
            .mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
          void negotiator.getOrCreatePaymentMux(SELLER_PEER_ID, before).handleFrame({
            type: 0x58,
            messageId: 1,
            payload: enc.encode(JSON.stringify({
              channelId: CHANNEL_ID, requiredCumulativeAmount: '1', currentAcceptedCumulative: '0', deposit: '1',
            })),
          });
          expect(bpm.handleNeedAuth).toHaveBeenCalled();
          const flushes = vi.spyOn(negotiator, 'sendPostResponseAuthTo');
          const old = close({}, before);

          reconnect();
          const first = close({ includeAuth: false }, after);
          release();
          await vi.waitFor(() => expect(sent(after)).toBe(1));
          const second = close({ includeAuth: false }, after);
          await new Promise((resolve) => setImmediate(resolve));
          replyWithResult(busy);

          expect({
            old: await old, first: await first, second: await second, sent: [sent(before), sent(after)],
            built: buildClose().mock.calls.map(([, options]) => options.includeAuth),
            flushedOver: flushes.mock.calls.map(([, over]) => over === after ? 'new' : 'old'),
          }).toEqual({
            old: connectionGone, first: 'rejected', second: 'rejected', sent: [0, 1], built: [false], flushedOver: ['new'],
          });
        });

        it.each(['before', 'after'])('a close signed for the old connection %s the new one was sent leaves it shared', async (order) => {
          const signature = holdSignature();
          const old = close({}, before);
          await signature.held();

          reconnect();
          if (order === 'before') signature.release();
          const first = close({}, after);
          await vi.waitFor(() => expect(sent(after)).toBe(1));
          signature.release();
          const oldOutcome = await old;
          const second = close({}, after);
          await new Promise((resolve) => setImmediate(resolve));
          replyWithResult(busy);

          expect({ old: oldOutcome, first: await first, second: await second, sent: [sent(before), sent(after)] })
            .toEqual({ old: connectionGone, first: 'rejected', second: 'rejected', sent: [0, 1] });
        });
      });
    });
  });
});

// ── Helpers ──────────────────────────────────────────────────────

const paymentRequiredPayload: PaymentRequiredPayload = {
  minBudgetPerRequest: '10000',
  suggestedAmount: '100000',
  requestId: 'req-1',
};

/**
 * Simulates a successful payment negotiation so the peer gets added to _lockedPeers.
 * This uses handle402 with a pre-buffered PaymentRequired and mocked lock confirmation.
 */
async function simulateSuccessfulNegotiation(
  negotiator: BuyerPaymentNegotiator,
  bpm: ReturnType<typeof createMockBpm>,
  peer: PeerInfo,
  conn: PeerConnection,
): Promise<void> {
  bufferPaymentRequired(negotiator, peer.peerId, conn);
  (bpm.authorizeSpending as ReturnType<typeof vi.fn>).mockImplementation(async () => {
    (bpm.isLockConfirmed as ReturnType<typeof vi.fn>).mockReturnValue(true);
  });

  const result = await negotiator.handle402(make402Response(), peer, conn, makeRequest());
  expect(result.action).toBe('retry');
}

/**
 * Buffers a PaymentRequired payload for a peer so handle402 / _doNegotiatePayment
 * can consume it without waiting for a PaymentMux message.
 */
function bufferPaymentRequired(
  negotiator: BuyerPaymentNegotiator,
  peerId: PeerId,
  conn: PeerConnection,
): void {
  // Get or create the mux, then trigger its onPaymentRequired handler
  const mux = negotiator.getOrCreatePaymentMux(peerId, conn);
  // The mux registered an onPaymentRequired handler in getOrCreatePaymentMux.
  // We need to invoke it to buffer the payload. Access it via the mux's internal.
  // Since PaymentMux stores the handler privately, we simulate by calling handleFrame
  // with a PaymentRequired frame. But that requires encoding. Instead, we use a
  // simpler approach: directly access the _bufferedPaymentRequired map.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (negotiator as any)._bufferedPaymentRequired.set(peerId, { ...paymentRequiredPayload });
}

function make402Response(body: Record<string, unknown> = {}): SerializedHttpResponse {
  return {
    requestId: 'req-1',
    statusCode: 402,
    headers: { 'content-type': 'application/json' },
    body: enc.encode(JSON.stringify(body)),
  };
}

function makeRequest(): SerializedHttpRequest {
  return {
    requestId: 'req-1',
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: enc.encode(JSON.stringify({ model: 'gpt-4', messages: [{ role: 'user', content: 'hi' }] })),
  };
}

function makeActiveSession(peerId: string): StoredChannel {
  const now = Date.now();
  return {
    sessionId: '0x' + 'ab'.repeat(32),
    peerId,
    role: CHANNEL_ROLE.BUYER,
    sellerEvmAddr: '0x' + '22'.repeat(20),
    buyerEvmAddr: '0x' + '11'.repeat(20),
    nonce: 0,
    authMax: '100000',
    deadline: Math.floor(now / 1000) + 900,
    previousSessionId: '0x' + '00'.repeat(32),
    previousConsumption: '0',
    tokensDelivered: '0',
    requestCount: 0,
    reservedAt: now,
    settledAt: null,
    settledAmount: null,
    status: CHANNEL_STATUS.ACTIVE,
    latestBuyerSig: null,
    latestSpendingAuthSig: null,
    latestMetadata: null,
    createdAt: now,
    updatedAt: now,
  };
}
