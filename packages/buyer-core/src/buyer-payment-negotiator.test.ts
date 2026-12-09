import { describe, expect, it, vi } from 'vitest';
import { Wallet } from 'ethers';
import { makeChannelsDomain, signReserveAuth } from '@antseed/protocol/signatures';
import { BuyerPaymentNegotiator, paymentRequiredTokenPricing } from './buyer-payment-negotiator.js';
import { estimateMaxTokenCostUsdc, estimateTokensFromBytesSampled, tryComputeTokenCostUsdc, type ServicePricing } from './pricing.js';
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

  describe('cache-write and long-context token pricing', () => {
    const TIERED: ServicePricing = {
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.3,
      cacheWriteUsdPerMillion: 3.75,
      contextTiers: [{ aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5, cachedInputUsdPerMillion: 0.6 }],
    };
    const peerWith = (overrides: Partial<BuyerPeerView> = {}): BuyerPeerView => ({
      peerId: toPeerId('6'.repeat(40)),
      defaultInputUsdPerMillion: 1,
      defaultOutputUsdPerMillion: 2,
      defaultCachedInputUsdPerMillion: 0.5,
      ...overrides,
    });
    const bare = () => Object.create(BuyerPaymentNegotiator.prototype) as BuyerPaymentNegotiator & Record<string, unknown>;

    it('copies a service\'s cache-write price and context tiers into the session pricing map, and keeps defaults flat', () => {
      const negotiator = bare();
      const peer = peerWith({
        providerPricing: {
          example: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, services: { 'example-model': TIERED, 'flat-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } },
        },
      });
      const map = (negotiator as unknown as { _buildPricingMap(p: BuyerPeerView): { defaults: ServicePricing; services: Record<string, ServicePricing> } })._buildPricingMap(peer);
      expect(map.services['example-model']).toEqual(TIERED);
      // A copy: the session never shares tier objects with the peer view.
      expect(map.services['example-model']!.contextTiers).not.toBe(TIERED.contextTiers);
      expect(map.services['flat-model']).not.toHaveProperty('cacheWriteUsdPerMillion');
      expect(map.services['flat-model']).not.toHaveProperty('contextTiers');
      expect(Object.keys(map.defaults).sort()).toEqual(['cachedInputUsdPerMillion', 'inputUsdPerMillion', 'outputUsdPerMillion']);
      const defaults = (negotiator as unknown as { _peerDefaultPricing(p: BuyerPeerView): ServicePricing })._peerDefaultPricing(peer);
      expect(Object.keys(defaults).sort()).toEqual(['cachedInputUsdPerMillion', 'inputUsdPerMillion', 'outputUsdPerMillion']);
    });

    it('drops PaymentRequired prices it cannot use instead of overwriting the defaults', () => {
      const peer = peerWith();
      expect(paymentRequiredTokenPricing({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 }, peer))
        .toEqual({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.3 });
      // One unusable price: the default stands for it.
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 4e-7, 1e10, '3' as unknown as number]) {
        expect(paymentRequiredTokenPricing({ inputUsdPerMillion: bad, outputUsdPerMillion: 15, cachedInputUsdPerMillion: bad }, peer), String(bad))
          .toEqual({ inputUsdPerMillion: 1, outputUsdPerMillion: 15, cachedInputUsdPerMillion: 0.5 });
      }
      // No usable price at all: the peer's defaults.
      expect(paymentRequiredTokenPricing({ inputUsdPerMillion: Number.NaN, outputUsdPerMillion: -2 }, peer))
        .toEqual({ inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5 });
      expect(paymentRequiredTokenPricing({}, { })).toBeUndefined();
      expect(paymentRequiredTokenPricing({ inputUsdPerMillion: Number.NaN }, { })).toBeUndefined();
    });

    function negotiatorWithBpm(pricing: ServicePricing | null) {
      const negotiator = bare();
      const bpm = {
        getRequestBilling: vi.fn(() => undefined),
        getSessionPricing: vi.fn(() => pricing),
        recordDeliveredResponse: vi.fn(),
        recordAndPersistTokens: vi.fn(),
      };
      Object.assign(negotiator as object, { _bpm: bpm, _lastResponseCost: new Map() });
      return { negotiator, bpm };
    }

    it('records the cache writes of a response and prices them exactly', () => {
      const { negotiator, bpm } = negotiatorWithBpm(TIERED);
      const peer = peerWith();
      const body = new TextEncoder().encode(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 100_000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 40_000, output_tokens: 10_000 },
      }));
      negotiator.estimateCostFromResponse(peer, { requestId: 'r1', statusCode: 200, headers: {}, body }, 'example-model', 'r1');
      // 100k × 3 + 50k × 0.3 + 40k × 3.75 + 10k × 15, all at the base level (T = 190k).
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(peer.peerId, 'r1', expect.objectContaining({
        costUsdc: 615_000n,
        usage: expect.objectContaining({ inputTokens: 190_000n, cachedInputTokens: 50_000n, cacheWriteInputTokens: 40_000n, outputTokens: 10_000n }),
      }));
      const last = (negotiator as unknown as { _lastResponseCost: Map<string, { costUsdc: bigint; cacheWriteInputTokens: bigint }> })._lastResponseCost.get(peer.peerId);
      expect(last).toMatchObject({ costUsdc: 615_000n, cacheWriteInputTokens: 40_000n });
    });

    it('records a chat answer with no usage figure at the exact cost of its estimated counts, not an unreached tier', () => {
      // A cheap base with a tier no real request reaches, priced far above it.
      const UNREACHED: ServicePricing = {
        inputUsdPerMillion: 3,
        outputUsdPerMillion: 15,
        contextTiers: [{ aboveInputTokens: 10_000_000, inputUsdPerMillion: 900, outputUsdPerMillion: 900 }],
      };
      const { negotiator, bpm } = negotiatorWithBpm(UNREACHED);
      const peer = peerWith();
      const requestBody = new TextEncoder().encode(JSON.stringify({ model: 'example-model', messages: [{ role: 'user', content: 'hello '.repeat(50) }] }));
      const body = new TextEncoder().encode(JSON.stringify({
        id: 'chatcmpl-1', object: 'chat.completion', model: 'example-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Bonjour. '.repeat(20) }, finish_reason: 'stop' }],
      }));
      negotiator.estimateCostFromResponse(peer, { requestId: 'r3', statusCode: 200, headers: {}, body }, 'example-model', 'r3', requestBody);
      const recorded = bpm.recordDeliveredResponse.mock.calls[0]![2] as { costUsdc: bigint; usage: { inputTokens: bigint; outputTokens: bigint } };
      const inputTokens = Number(recorded.usage.inputTokens);
      const outputTokens = Number(recorded.usage.outputTokens);
      expect(inputTokens).toBeGreaterThan(0);
      expect(outputTokens).toBeGreaterThan(0);
      // The base level, as the seller bills the same estimated counts.
      const base = tryComputeTokenCostUsdc(
        { freshInputTokens: inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens },
        { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      );
      expect(recorded.costUsdc).toBe(base);
      expect(recorded.costUsdc).toBeLessThan(estimateMaxTokenCostUsdc(inputTokens, outputTokens, UNREACHED)!);
      const last = (negotiator as unknown as { _lastResponseCost: Map<string, { costUsdc: bigint }> })._lastResponseCost.get(peer.peerId);
      expect(last?.costUsdc).toBe(base);
    });

    it('records no token cost for a response whose pricing cannot be priced exactly', () => {
      const { negotiator, bpm } = negotiatorWithBpm({ inputUsdPerMillion: Number.NaN, outputUsdPerMillion: 1 });
      const body = new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      expect(() => negotiator.estimateCostFromResponse(peerWith(), { requestId: 'r2', statusCode: 200, headers: {}, body }, 'm', 'r2')).not.toThrow();
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(expect.anything(), 'r2', expect.objectContaining({ costUsdc: 0n }));
    });

    it('bounds a cut-off attempt at the worst level its prompt can reach', () => {
      const { negotiator, bpm } = negotiatorWithBpm(TIERED);
      const requestBody = new TextEncoder().encode(JSON.stringify({ model: 'example-model', max_tokens: 1_000, messages: [{ role: 'user', content: 'hello '.repeat(200) }] }));
      const partial = { requestId: 'cut', statusCode: 200, headers: {}, body: new TextEncoder().encode('data: {"choices":[]}\n\n') };
      negotiator.estimateCostFromPartialResponse(peerWith(), { requestId: 'cut', body: requestBody }, partial, 'example-model');
      const promptTokens = estimateTokensFromBytesSampled(requestBody);
      // The 200k tier is far beyond twice this small prompt: the base level,
      // input side at the cache-write price 3.75 per million, output 15.
      const expected = estimateMaxTokenCostUsdc(promptTokens, 1_000, TIERED, promptTokens * 2);
      expect(expected).toBe(BigInt(Math.round(promptTokens * 3.75 + 1_000 * 15)));
      expect(expected).toBeLessThan(estimateMaxTokenCostUsdc(promptTokens, 1_000, TIERED)!);
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(expect.anything(), 'cut', { costUsdc: expected, cutOff: true });
    });

    it('counts a tier within twice the prompt estimate for a cut-off attempt, and none beyond it', () => {
      const requestBody = new TextEncoder().encode(JSON.stringify({ model: 'example-model', max_tokens: 1_000, messages: [{ role: 'user', content: 'hello '.repeat(200) }] }));
      const promptTokens = estimateTokensFromBytesSampled(requestBody);
      const partial = { requestId: 'cut', statusCode: 200, headers: {}, body: new Uint8Array(0) };
      const tierAbove = (aboveInputTokens: number): ServicePricing => ({
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 1,
        contextTiers: [{ aboveInputTokens, inputUsdPerMillion: 4, outputUsdPerMillion: 4 }],
      });
      // An estimate short by up to half still reaches the next tier.
      const near = negotiatorWithBpm(tierAbove(promptTokens * 2 - 1));
      near.negotiator.estimateCostFromPartialResponse(peerWith(), { requestId: 'cut', body: requestBody }, partial, 'example-model');
      expect(near.bpm.recordDeliveredResponse).toHaveBeenCalledWith(expect.anything(), 'cut', { costUsdc: BigInt((promptTokens + 1_000) * 4), cutOff: true });
      // At twice the estimate it is out of reach: strict `>`.
      const far = negotiatorWithBpm(tierAbove(promptTokens * 2));
      far.negotiator.estimateCostFromPartialResponse(peerWith(), { requestId: 'cut', body: requestBody }, partial, 'example-model');
      expect(far.bpm.recordDeliveredResponse).toHaveBeenCalledWith(expect.anything(), 'cut', { costUsdc: BigInt(promptTokens + 1_000), cutOff: true });
    });

    it('records a cut-off attempt at 0 when its pricing cannot be priced exactly', () => {
      const { negotiator, bpm } = negotiatorWithBpm({ inputUsdPerMillion: 1, outputUsdPerMillion: 1, cacheWriteUsdPerMillion: -1 });
      const requestBody = new TextEncoder().encode(JSON.stringify({ model: 'm', max_tokens: 10, messages: [] }));
      negotiator.estimateCostFromPartialResponse(peerWith(), { requestId: 'cut2', body: requestBody }, { requestId: 'cut2', statusCode: 200, headers: {}, body: new Uint8Array(0) }, 'm');
      expect(bpm.recordDeliveredResponse).toHaveBeenCalledWith(expect.anything(), 'cut2', { costUsdc: 0n, cutOff: true });
    });
  });
});
