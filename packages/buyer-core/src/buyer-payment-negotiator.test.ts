import { describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { makeChannelsDomain, signReserveAuth } from '@antseed/protocol/signatures';
import { BuyerPaymentNegotiator } from './buyer-payment-negotiator.js';
import { isEarlyFailedSseResponse } from '@antseed/api-adapter';
import { BuyerPaymentManager } from './buyer-payment-manager.js';
import type { BuyerConnection, BuyerPeerView } from './interfaces.js';
import { ConnectionState, toPeerId } from '@antseed/protocol';
import type { OneOffChannelPlan } from '@antseed/protocol/messages';

describe('BuyerPaymentNegotiator', () => {
  describe('payment mux per peer', () => {
    function negotiatorWithMuxes(): BuyerPaymentNegotiator {
      const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
      Object.assign(negotiator as object, { _muxes: new Map() });
      return negotiator;
    }
    const connection = (state: ConnectionState) => {
      const conn = { state, send: vi.fn(), on: vi.fn(), off: vi.fn() };
      return conn as unknown as BuyerConnection & { state: ConnectionState; send: ReturnType<typeof vi.fn> };
    };

    it('sends over the live connection after a reconnect left the old connection\'s mux behind', () => {
      const negotiator = negotiatorWithMuxes();
      const peer = toPeerId('ab'.repeat(20));
      const old = connection(ConnectionState.Open);
      const first = negotiator.getOrCreatePaymentMux(peer, old);
      expect(negotiator.getOrCreatePaymentMux(peer, old)).toBe(first);

      // The seller restarts: a new connection registers before the old one's cleanup ran.
      old.state = ConnectionState.Failed;
      const fresh = connection(ConnectionState.Open);
      const replaced = negotiator.getOrCreatePaymentMux(peer, fresh);
      expect(replaced).not.toBe(first);
      expect(replaced.sendsOver(fresh)).toBe(true);
      // Work still finishing on the dead connection does not bring its mux back, nor does a closing one.
      expect(negotiator.getOrCreatePaymentMux(peer, old)).toBe(replaced);
      const closing = connection(ConnectionState.Closing);
      expect(negotiator.getOrCreatePaymentMux(peer, closing)).toBe(replaced);
    });
  });

  describe('external spending auth header', () => {
    const payload = {
      channelId: `0x${'1'.repeat(64)}`,
      cumulativeAmount: '1000',
      metadataHash: `0x${'2'.repeat(64)}`,
      metadata: '0x00',
      spendingAuthSig: '0x1234',
    };
    const peer: BuyerPeerView = { peerId: toPeerId('4'.repeat(40)) };
    const wallet = new Wallet(`0x${'11'.repeat(32)}`);
    const domain = makeChannelsDomain(8453, `0x${'7'.repeat(40)}`);
    // Only the ReserveAuth check of the real payment manager is used.
    const bpm = Object.assign(Object.create(BuyerPaymentManager.prototype) as object, {
      _channelsDomain: domain,
      _identity: { wallet },
      adoptPersistedAuthorization: vi.fn(),
    });
    const connection = { state: ConnectionState.Connected, send: vi.fn(), on: vi.fn(), off: vi.fn() } as unknown as BuyerConnection;

    function header(value: Record<string, unknown>): string {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
    }

    function negotiatorWith(channelStore: object | null) {
      const sendSpendingAuth = vi.fn();
      const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
      Object.assign(negotiator as object, {
        getOrCreatePaymentMux: () => ({ sendSpendingAuth }),
        _resolveSellerAddr: async () => `0x${'3'.repeat(40)}`,
        _channelStore: channelStore,
        _identity: { wallet: { address: wallet.address } },
        _bpm: bpm,
        _waitForLockConfirmation: async () => {},
        _lockedPeers: new Set(),
        _paymentWork: new Map(),
        _emit: { emit: vi.fn() },
      });
      return { negotiator, sendSpendingAuth };
    }

    it('decodes a browser-compatible header', async () => {
      const { negotiator, sendSpendingAuth } = negotiatorWith(null);

      await negotiator.applyExternalSpendingAuth(peer, connection, header(payload));

      expect(sendSpendingAuth).toHaveBeenCalledWith(payload);
    });

    it.each([
      ['not hex', 'channel-1'],
      ['shorter than 32 bytes', `0x${'1'.repeat(62)}`],
      ['not a string', 7],
    ])('rejects a channelId that is %s, storing and sending nothing', async (_shape, channelId) => {
      const store = { commitAuthorization: vi.fn(), upsertChannel: vi.fn() };
      const { negotiator, sendSpendingAuth } = negotiatorWith(store);

      await expect(negotiator.applyExternalSpendingAuth(peer, connection, header({ ...payload, channelId })))
        .rejects.toMatchObject({ code: 'invalid-spending-auth-header' });
      expect({ stored: store.commitAuthorization.mock.calls.length + store.upsertChannel.mock.calls.length, sent: sendSpendingAuth.mock.calls.length })
        .toEqual({ stored: 0, sent: 0 });
    });

    // Replaces the whole row on write, like the browser buyer's stores.
    function rowStore() {
      const rows = new Map<string, { deadline: number }>();
      const store = {
        getChannel: (id: string) => rows.get(id) ?? null,
        commitAuthorization: vi.fn(async (row: { sessionId: string; deadline: number }) => { rows.set(row.sessionId, row); }),
      };
      return { rows, store };
    }
    const signedBy = (signer: Wallet, maxAmount: string, deadline: number) =>
      signReserveAuth(signer, domain, { channelId: payload.channelId, maxAmount: BigInt(maxAmount), deadline: BigInt(deadline) });
    const reserveHeader = async (reserveDeadline: number, reserveMaxAmount = '1000000') => header({
      ...payload,
      cumulativeAmount: '0',
      reserveSalt: `0x${'6'.repeat(64)}`,
      reserveMaxAmount,
      reserveDeadline,
      spendingAuthSig: await signedBy(wallet, reserveMaxAmount, reserveDeadline),
    });
    const reserveDeadline = Math.floor(Date.now() / 1000) + 900;

    it('takes the deadline of a later reserve this buyer signed', async () => {
      const { rows, store } = rowStore();
      const { negotiator } = negotiatorWith(store);

      await negotiator.applyExternalSpendingAuth(peer, connection, await reserveHeader(reserveDeadline));
      await negotiator.applyExternalSpendingAuth(peer, connection, await reserveHeader(reserveDeadline + 3600, '2000000'));

      expect(rows.get(payload.channelId)?.deadline).toBe(reserveDeadline + 3600);
    });

    it.each([
      { label: 'without a deadline', extra: {} },
      { label: 'with a deadline', extra: { reserveDeadline: reserveDeadline + 3600 } },
      { label: 'with a deadline and a max amount that are not signed', extra: { reserveDeadline: reserveDeadline + 3600, reserveMaxAmount: '2000000' } },
    ])('keeps the stored deadline after a spending header $label', async ({ extra }) => {
      const { rows, store } = rowStore();
      const { negotiator } = negotiatorWith(store);

      await negotiator.applyExternalSpendingAuth(peer, connection, await reserveHeader(reserveDeadline));
      await negotiator.applyExternalSpendingAuth(peer, connection, header({ ...payload, ...extra }));

      expect(rows.get(payload.channelId)?.deadline).toBe(reserveDeadline);
    });

    it('keeps the stored deadline after a reserve another wallet signed', async () => {
      const { rows, store } = rowStore();
      const { negotiator } = negotiatorWith(store);
      const other = new Wallet(`0x${'22'.repeat(32)}`);

      await negotiator.applyExternalSpendingAuth(peer, connection, await reserveHeader(reserveDeadline));
      await negotiator.applyExternalSpendingAuth(peer, connection, header({
        ...payload, reserveMaxAmount: '2000000', reserveDeadline: reserveDeadline + 3600,
        spendingAuthSig: await signedBy(other, '2000000', reserveDeadline + 3600),
      }));

      expect(rows.get(payload.channelId)?.deadline).toBe(reserveDeadline);
    });

    it('takes the deadline of an opening reserve without a max amount, signed again for a stored channel', async () => {
      const { rows, store } = rowStore();
      const { negotiator } = negotiatorWith(store);
      // The seller checks such a header as a ReserveAuth over its cumulative amount.
      const legacy = async (deadline: number) => header({
        ...payload, cumulativeAmount: '1000000', reserveDeadline: deadline,
        spendingAuthSig: await signedBy(wallet, '1000000', deadline),
      });

      await negotiator.applyExternalSpendingAuth(peer, connection, await legacy(reserveDeadline));
      await negotiator.applyExternalSpendingAuth(peer, connection, await legacy(reserveDeadline + 3600));

      expect(rows.get(payload.channelId)?.deadline).toBe(reserveDeadline + 3600);
    });

    it('stores the deadline of a first header without a reserve max amount', async () => {
      const { rows, store } = rowStore();
      const { negotiator } = negotiatorWith(store);

      await negotiator.applyExternalSpendingAuth(peer, connection, header({ ...payload, cumulativeAmount: '1000000', reserveDeadline }));

      expect(rows.get(payload.channelId)?.deadline).toBe(reserveDeadline);
    });
  });

  describe('one-off video channels', () => {
    const peer: BuyerPeerView = { peerId: toPeerId('5'.repeat(40)) };
    const connection = { state: ConnectionState.Connected } as BuyerConnection;
    const requestId = 'video-create';
    const channelId = `0x${'9'.repeat(64)}`;

    function plan(overrides: Partial<OneOffChannelPlan> = {}): OneOffChannelPlan {
      return {
        openingReserveAmount: '1000000',
        requiredCumulativeAmount: '650000',
        requestCost: '4200000',
        ...overrides,
      };
    }

    function paymentRequired(body: Record<string, unknown>) {
      return {
        requestId,
        statusCode: 402,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify(body)),
      };
    }

    function makeNegotiator(options: { available?: bigint; acked?: boolean; existing?: string | null } = {}) {
      const { available = 5_000_000n, acked = true, existing = null } = options;
      const bpm = {
        maxReserveAmountUsdc: 1_000_000n,
        maxVideoRequestUsdc: 10_000_000n,
        getActiveSession: vi.fn(() => ({ sessionId: `0x${'1'.repeat(64)}` })),
        getRequestBilling: vi.fn(() => ({
          context: { sellerPeerId: peer.peerId },
          requestFacts: { kind: 'video', video: { action: 'create' } },
          estimatedCostUsdc: 4_200_000n,
        })),
        getOneOffChannelForRequest: vi.fn(() => existing),
        isOneOffChannelConfirmed: vi.fn(() => false),
        openOneOffChannel: vi.fn(async () => channelId),
        waitForOneOffAck: vi.fn(async () => acked),
        confirmOneOffChannelOnChain: vi.fn(async () => {}),
        retireOneOffChannel: vi.fn(),
        retireSession: vi.fn(),
        reconcileReserveAmount: vi.fn(async () => {}),
      };
      const getSession = vi.fn(async () => ({ deposit: 4_200_000n, status: 1 }));
      const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
      Object.assign(negotiator as object, {
        _bpm: bpm,
        _identity: { wallet: { address: `0x${'6'.repeat(40)}` } },
        _depositsClient: { getBuyerBalance: vi.fn(async () => ({ available, reserved: 0n })) },
        _channelsClient: {
          getSession,
          getFirstSignCap: vi.fn(async () => 1_000_000n),
          getTopUpSettledThresholdBps: vi.fn(async () => 6_500n),
        },
        _isChainReachable: null,
        _onChainReadFailure: null,
        _lockedPeers: new Set([peer.peerId]),
        _bufferedPaymentRequired: new Map(),
        _pendingNeedAuth: new Set(),
        _paymentWork: new Map(),
        _oneOffLocks: new Map(),
        _topUpThresholdBps: null,
        _firstSignCapValue: null,
        getOrCreatePaymentMux: () => ({}),
      });
      return { negotiator, bpm, getSession };
    }

    it('opens a dedicated channel and leaves the session channel alone', async () => {
      const { negotiator, bpm } = makeNegotiator();
      const result = await negotiator.handle402(
        paymentRequired({ error: 'payment_required', code: 'one_off_channel_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000', oneOffPlan: plan() }),
        peer,
        connection,
        { requestId } as never,
      );

      expect(result).toEqual({ action: 'retry' });
      expect(bpm.openOneOffChannel).toHaveBeenCalledWith(peer.peerId, requestId, plan(), expect.anything(), undefined);
      expect(bpm.retireSession).not.toHaveBeenCalled();
      expect(bpm.reconcileReserveAmount).not.toHaveBeenCalled();
    });

    it('needs no serious fee for a video within the opening cap', async () => {
      const { negotiator, bpm } = makeNegotiator();
      bpm.getRequestBilling.mockReturnValue({
        context: { sellerPeerId: peer.peerId },
        requestFacts: { kind: 'video', video: { action: 'create' } },
        estimatedCostUsdc: 800_000n,
      });
      const small = plan({ openingReserveAmount: '800000', requiredCumulativeAmount: '0', requestCost: '800000' });

      await negotiator.openOneOffChannelForRequest(peer, connection, requestId, small);

      expect(bpm.openOneOffChannel).toHaveBeenCalledWith(peer.peerId, requestId, small, expect.anything(), undefined);
    });

    it('returns insufficient_deposits when the buyer cannot cover the video', async () => {
      const { negotiator, bpm } = makeNegotiator({ available: 4_199_999n });
      const result = await negotiator.handle402(
        paymentRequired({ error: 'payment_required', code: 'one_off_channel_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000', oneOffPlan: plan() }),
        peer,
        connection,
        { requestId } as never,
      );

      expect(result.action).toBe('return');
      expect(bpm.openOneOffChannel).not.toHaveBeenCalled();
    });

    it.each([
      ['wrong threshold', { requiredCumulativeAmount: '850000' }],
      ['wrong opening reserve', { openingReserveAmount: '500000' }],
      ['wrong price', { requestCost: '4300000' }],
    ])('rejects a plan with %s', async (_label, overrides) => {
      const { negotiator, bpm } = makeNegotiator();

      await expect(negotiator.openOneOffChannelForRequest(peer, connection, requestId, plan(overrides))).rejects.toMatchObject({
        code: 'peer-protocol-violation',
      });
      expect(bpm.openOneOffChannel).not.toHaveBeenCalled();
    });

    it('does not blame the seller when the contract limits cannot be read', async () => {
      const { negotiator, bpm } = makeNegotiator();
      (negotiator as any)._channelsClient.getTopUpSettledThresholdBps.mockRejectedValue(new Error('rpc down'));

      await expect(negotiator.openOneOffChannelForRequest(peer, connection, requestId, plan())).rejects.toMatchObject({
        code: 'chain-rpc-unavailable',
      });
      expect(bpm.openOneOffChannel).not.toHaveBeenCalled();
    });

    it('falls back to the on-chain reserve when the AuthAck is lost', async () => {
      const { negotiator, bpm, getSession } = makeNegotiator({ acked: false });
      let now = 1_000_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      bpm.waitForOneOffAck.mockImplementation(async () => {
        now += 1_000;
        return false;
      });

      try {
        await negotiator.openOneOffChannelForRequest(peer, connection, requestId, plan());
      } finally {
        clock.mockRestore();
      }

      expect(getSession).toHaveBeenCalledWith(channelId);
      expect(bpm.confirmOneOffChannelOnChain).toHaveBeenCalledWith(channelId, 4_200_000n);
      // The reserve was visible from the first read; the buyer still waited out the grace window.
      expect(now - 1_000_000).toBeGreaterThanOrEqual(15_000);
    });

    it('falls back to the opening reserve at the timeout when the AuthAck is lost and the seller tops up only after the create', async () => {
      const { negotiator, bpm, getSession } = makeNegotiator({ acked: false });
      getSession.mockImplementation(async () => ({ deposit: 1_000_000n, status: 1 }));
      let confirmed = false;
      bpm.confirmOneOffChannelOnChain.mockImplementation(async () => { confirmed = true; });
      bpm.isOneOffChannelConfirmed.mockImplementation(() => confirmed);
      let now = 1_000_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      bpm.waitForOneOffAck.mockImplementation(async () => {
        now += 1_000;
        return false;
      });

      try {
        await negotiator.openOneOffChannelForRequest(peer, connection, requestId, plan());
      } finally {
        clock.mockRestore();
      }

      expect(bpm.confirmOneOffChannelOnChain).toHaveBeenCalledOnce();
      expect(bpm.confirmOneOffChannelOnChain).toHaveBeenCalledWith(channelId, 1_000_000n, 1_000_000n);
      // Only at the timeout: an older seller acknowledges after its topUp, which can take most of the wait.
      expect(now - 1_000_000).toBeGreaterThanOrEqual(45_000);
    });

    it('waits the whole timeout for an older seller that acknowledges only after a slow topUp', async () => {
      const { negotiator, bpm, getSession } = makeNegotiator({ acked: false });
      getSession.mockImplementation(async () => ({ deposit: 1_000_000n, status: 1 }));
      let now = 1_000_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      bpm.waitForOneOffAck.mockImplementation(async () => {
        now += 1_000;
        // The topUp lands and the AuthAck arrives 40 s after the reserve.
        return now - 1_000_000 >= 40_000;
      });

      try {
        await negotiator.openOneOffChannelForRequest(peer, connection, requestId, plan());
      } finally {
        clock.mockRestore();
      }

      expect(bpm.confirmOneOffChannelOnChain).not.toHaveBeenCalled();
      expect(now - 1_000_000).toBe(40_000);
    });

    it('waits for the AuthAck when the reserve is on-chain before the seller registers it', async () => {
      const { negotiator, bpm, getSession } = makeNegotiator({ acked: false });
      let polls = 0;
      bpm.waitForOneOffAck.mockImplementation(async () => ++polls >= 3);

      await negotiator.openOneOffChannelForRequest(peer, connection, requestId, plan());

      expect(getSession).toHaveBeenCalledTimes(2);
      expect(bpm.confirmOneOffChannelOnChain).not.toHaveBeenCalled();
    });

    it('refuses a second channel for a request whose channel is already confirmed', async () => {
      const { negotiator, bpm } = makeNegotiator({ existing: channelId });
      bpm.isOneOffChannelConfirmed.mockReturnValue(true);

      await expect(negotiator.openOneOffChannelForRequest(peer, connection, requestId, plan())).rejects.toMatchObject({
        code: 'peer-protocol-violation',
      });
      expect(bpm.openOneOffChannel).not.toHaveBeenCalled();
    });
  });

  describe('video spend cap from the caller', () => {
    const peer: BuyerPeerView = { peerId: toPeerId('7'.repeat(40)) };
    // 8 s at $0.10/s: $0.80.
    const request = {
      requestId: 'video-create',
      method: 'POST',
      path: '/api/v1/video/queue',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'wan-2.5', prompt: 'An ant', duration: '8s' })),
    };
    const route = {
      sellerPeerId: peer.peerId,
      provider: 'venice',
      service: 'wan-2.5',
      serviceApiProtocol: 'venice-video' as const,
      unitModel: { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.1 }] },
    };

    function makeNegotiator() {
      const bpm = { maxVideoRequestUsdc: 5_000_000n, trackRequestBilling: vi.fn(), trackRequestService: vi.fn() };
      const negotiator = Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator;
      Object.assign(negotiator as object, { _bpm: bpm });
      return { negotiator, bpm };
    }

    it('refuses a video priced above what the caller has left, before anything is sent', () => {
      const { negotiator, bpm } = makeNegotiator();
      expect(() => negotiator.trackRequestBillingContext(request, 'wan-2.5', route, 799_999n))
        .toThrow(/Video costs 0\.8\d* USDC, more than the 0\.79\d* USDC left/);
      expect(bpm.trackRequestBilling).not.toHaveBeenCalled();
    });

    it('accepts a video the caller can still afford, and any video without a cap', () => {
      const { negotiator, bpm } = makeNegotiator();
      // The price is returned, so an accepted create can report it to the caller.
      expect(negotiator.trackRequestBillingContext(request, 'wan-2.5', route, 800_000n)).toBe(800_000n);
      negotiator.trackRequestBillingContext(request, 'wan-2.5', route);
      expect(bpm.trackRequestBilling).toHaveBeenCalledTimes(2);
      expect(bpm.trackRequestBilling.mock.calls[0]![1]).toMatchObject({ estimatedCostUsdc: 800_000n });
    });
  });

  describe('isEarlyFailedSseResponse', () => {
    const enc = new TextEncoder();

    it('detects pre-content stream errors and premature EOF with or without content-type: text/event-stream', () => {
      // Responses response.failed with omitted content-type
      expect(isEarlyFailedSseResponse({
        statusCode: 200,
        headers: {},
        body: enc.encode(
          'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\n\n' +
          'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n',
        ),
      })).toBe(true);

      // Anthropic message_start with input_tokens -> event: error
      expect(isEarlyFailedSseResponse({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: enc.encode(
          'event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n' +
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n',
        ),
      })).toBe(true);

      // Anthropic pre-content premature EOF (message_start only, no content, no message_stop)
      expect(isEarlyFailedSseResponse({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: enc.encode(
          'event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n',
        ),
      })).toBe(true);

      // Chat role-only opening followed by inline error
      expect(isEarlyFailedSseResponse({
        statusCode: 200,
        headers: {},
        body: enc.encode(
          'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n' +
          'data: {"error":{"message":"overloaded"}}\n\n',
        ),
      })).toBe(true);

      // Keepalive-only SSE stream
      expect(isEarlyFailedSseResponse({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: enc.encode(': keepalive\n\n'),
      })).toBe(true);
    });

    it('returns false once content was delivered, on clean terminal streams, and on JSON/non-2xx bodies', () => {
      // Mid-stream error AFTER content was delivered
      expect(isEarlyFailedSseResponse({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: enc.encode(
          'data: {"choices":[{"index":0,"delta":{"content":"Seeds"}}]}\n\n' +
          'event: error\ndata: upstream dropped\n\n',
        ),
      })).toBe(false);

      // Clean response.incomplete (e.g. max_output_tokens)
      expect(isEarlyFailedSseResponse({
        statusCode: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: enc.encode(
          'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\n\n' +
          'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[]}}\n\n',
        ),
      })).toBe(false);

      // Normal JSON body (even with error field)
      expect(isEarlyFailedSseResponse({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ id: 'resp_1', output: [] })),
      })).toBe(false);

      // Non-2xx status
      expect(isEarlyFailedSseResponse({
        statusCode: 500,
        headers: { 'content-type': 'text/event-stream' },
        body: enc.encode('event: error\ndata: boom\n\n'),
      })).toBe(false);
    });
  });
});
