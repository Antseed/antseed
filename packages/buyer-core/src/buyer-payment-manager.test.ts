import { describe, expect, it } from 'vitest';
import { Wallet } from 'ethers';
import { toPeerId } from '@antseed/protocol';
import { ConnectionState } from '@antseed/protocol/connection-state';
import { CONNECTION_CAPABILITY_RESPONSE_AUTH_V1, type SpendingAuthPayload } from '@antseed/protocol/messages';
import { BuyerPaymentManager } from './buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from './buyer-payment-negotiator.js';
import { mayStillBeCharged } from './errors.js';
import { BuyerRequestHandler } from './buyer-request-handler.js';
import { CHANNEL_STATUS, type BuyerChannelStore, type StoredChannel } from './channel-store-types.js';
import type { BuyerConnection } from './interfaces.js';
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

describe('BuyerPaymentManager unsigned spend', () => {
  it('counts answers that are not signed for yet, and is unknown while a paid request runs', async () => {
    const { manager, mux } = await sessionSignedUpTo(1_000n);
    const channelId = manager.getActiveSession(SELLER)!.sessionId;
    const needAuth = (requestId: string, cost: bigint, required: bigint) => manager.handleNeedAuth(SELLER, {
      channelId, requestId, lastRequestCost: cost.toString(), requiredCumulativeAmount: required.toString(), currentAcceptedCumulative: '1000', deposit: '10000000',
    }, mux);
    expect(manager.getUnsignedSpend(SELLER)).toBe(0n);

    manager.beginPaidRequest(SELLER);
    manager.beginPaidRequest(SELLER);
    expect(manager.getUnsignedSpend(SELLER)).toBeNull();
    manager.recordDeliveredResponse(SELLER, 'first', { costUsdc: 700n });
    manager.endPaidRequest(SELLER, 'first', true, true);
    expect(manager.getUnsignedSpend(SELLER)).toBeNull();
    manager.recordDeliveredResponse(SELLER, 'second', { costUsdc: 50n });
    manager.endPaidRequest(SELLER, 'second', true, true);
    expect(manager.getUnsignedSpend(SELLER)).toBe(750n);

    await needAuth('first', 700n, 1_700n);
    expect(manager.getUnsignedSpend(SELLER)).toBe(50n);
    // The seller says that it charges nothing for it.
    await needAuth('second', 0n, 1_700n);
    expect(manager.getUnsignedSpend(SELLER)).toBe(0n);
  });

  it('counts an answer as an older seller bills it where that is more', async () => {
    const { manager } = await sessionSignedUpTo(1_000n);
    manager.recordDeliveredResponse(SELLER, 'older', { costUsdc: 100n, olderSellerCostUsdc: 1_000n });
    expect(manager.getUnsignedSpend(SELLER)).toBe(1_000n);
    manager.recordDeliveredResponse(SELLER, 'same', { costUsdc: 50n, olderSellerCostUsdc: 50n });
    manager.recordDeliveredResponse(SELLER, 'lower', { costUsdc: 30n, olderSellerCostUsdc: 10n });
    expect(manager.getUnsignedSpend(SELLER)).toBe(1_080n);
  });

  it('takes nothing off for what was signed ahead at the seller\'s request', async () => {
    const { manager, mux } = await sessionSignedUpTo(1_000n);
    await manager.extendCurrentSpendingAuth(SELLER, 500_000n, mux, 4_000n);
    manager.recordDeliveredResponse(SELLER, 'next', { costUsdc: 700n });
    expect(manager.getUnsignedSpend(SELLER)).toBe(700n);
  });

  it('counts a cost that was accepted but is over what the reserve lets the buyer sign', async () => {
    const { manager, mux } = await sessionSignedUpTo(1_000n);
    manager.recordDeliveredResponse(SELLER, 'big', { costUsdc: 12_000_000n });
    await manager.handleNeedAuth(SELLER, {
      channelId: manager.getActiveSession(SELLER)!.sessionId, requestId: 'big', lastRequestCost: '12000000',
      requiredCumulativeAmount: '12001000', currentAcceptedCumulative: '1000', deposit: '10000000',
    }, mux);
    expect(manager.getCumulativeAmount(SELLER)).toBe(10_000_000n);
    expect(manager.getUnsignedSpend(SELLER)).toBe(2_001_000n);
  });
});

describe('a request whose answer cannot be recorded', () => {
  it('says that it may still be charged for, when it owes the seller for that answer', async () => {
    const usage = { choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1_000, completion_tokens: 10 } };
    for (const [name, charged, statusCode, headers, failing, price = 1] of [
      ['paid', true, 200, {}, 'upsertChannel'],
      ['paid, and it fails after it was recorded', true, 200, {}, 'getResponseAuthChannelId'],
      ['covered by a free allowance', false, 200, { 'x-antseed-free-tier': 'covered' }, 'getResponseAuthChannelId'],
      ['free', false, 200, {}, 'getResponseAuthChannelId', 0],
      ['an error answer', false, 500, {}, 'upsertChannel'],
    ] as const) {
      const { manager } = await sessionSignedUpTo(1_000n);
      const fail = () => { throw new Error('disk full'); };
      if (failing === 'upsertChannel') (manager as unknown as { _channelStore: BuyerChannelStore })._channelStore.upsertChannel = fail;
      else manager.getResponseAuthChannelId = fail;
      const negotiator = new BuyerPaymentNegotiator(
        { peerId: toPeerId('4'.repeat(40)), wallet: Wallet.createRandom() }, manager, null, null, null, {} as never, { emit: () => true } as never,
      );
      const handler = new BuyerRequestHandler({}, {
        localPeerId: toPeerId('4'.repeat(40)), negotiator, verificationStorage: null, verificationSampler: null,
        getConnection: async () => ({ state: ConnectionState.Connected, send: () => {}, on: () => {}, off: () => {} }) as never,
        getMux: () => ({
          sendProxyRequest: ({ requestId }: { requestId: string }, respond: (response: unknown, metadata: { streamingStart: boolean }) => void) => respond(
            { requestId, statusCode, headers: { 'content-type': 'application/json', ...headers }, body: new TextEncoder().encode(JSON.stringify(usage)) }, { streamingStart: false },
          ),
          cancelProxyRequest: () => {}, activeRequestCount: () => 1,
        }) as never,
        getVerificationMux: () => ({ waitForResponseAuth: () => new Promise(() => {}) }) as never,
        registerPaymentMux: () => {},
      });
      const error: unknown = await handler.sendRequest(
        { peerId: SELLER, providers: ['openai'], capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1], providerPricing: { openai: { defaults: { inputUsdPerMillion: price, outputUsdPerMillion: price } } } } as never,
        { requestId: 'answered', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"model":"k3","messages":[]}') },
      ).catch((failure: unknown) => failure);
      expect(String(error), name).toContain('disk full');
      expect(mayStillBeCharged(error), name).toBe(charged);
      if (charged) expect(manager.getUnsignedSpend(SELLER), name).toBeGreaterThan(0n);
    }
  });
});

describe('BuyerPaymentManager top-up hold', () => {
  /** A session on which delivered work is paid: `deliver` answers the NeedAuth of a request that cost `cost`. */
  const payingSession = async () => {
    const { manager, mux, sent } = await sessionSignedUpTo(1_000n);
    const channelId = manager.getActiveSession(SELLER)!.sessionId;
    let signed = 1_000n;
    let failure: unknown;
    /** Without a `requestId` the seller asks for headroom and names no request. Not `received`: the buyer got no answer. */
    const deliver = async (cost: bigint, requestId?: string, received = true): Promise<void> => {
      if (requestId && received) manager.recordDeliveredResponse(SELLER, requestId, { costUsdc: cost });
      const accepted = signed;
      signed += cost;
      await manager.handleNeedAuth(SELLER, {
        channelId,
        requiredCumulativeAmount: signed.toString(),
        currentAcceptedCumulative: accepted.toString(),
        deposit: '10000000',
        ...(requestId ? { requestId, lastRequestCost: cost.toString() } : {}),
      }, mux);
      expect(manager.getCumulativeAmount(SELLER)).toBe(signed);
    };
    const topUps = () => sent.filter((auth) => auth.reserveMaxAmount != null).length;

    type Send = [unknown, (response: unknown, metadata: { streamingStart: boolean }) => void, (chunk: unknown) => Promise<void>];
    let wire: Send | undefined;
    let settlePayment = (): void => {};
    const handler = new BuyerRequestHandler({}, {
      localPeerId: toPeerId('4'.repeat(40)),
      negotiator: {
        bpm: manager, getOrCreatePaymentMux: () => ({}), trackRequestBillingContext: () => {},
        estimateCostFromResponse: () => {}, estimateCostFromPartialResponse: () => {},
        handle402: () => new Promise((resolve) => { settlePayment = () => resolve({ action: 'retry' }); }),
      } as never,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => ({ state: ConnectionState.Connected, send: () => {}, on: () => {}, off: () => {} }) as never,
      getMux: () => ({ sendProxyRequest: (...args: Send) => { wire = args; }, cancelProxyRequest: () => {}, activeRequestCount: () => 1 }) as never,
      getVerificationMux: () => ({ waitForResponseAuth: () => new Promise(() => {}) }) as never,
      registerPaymentMux: () => {},
    });
    /** Sends a streamed request with the id `early` and returns once it is on the wire. */
    const send = async (options: { noNewReserve?: boolean; signal?: AbortSignal }) => {
      wire = undefined;
      const pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
      const answer = handler.sendRequest(
        { peerId: SELLER, providers: ['openai'], providerPricing: { openai: { defaults: pricing } } } as never,
        { requestId: 'early', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"model":"k3","stream":true}') },
        { onResponseStart: () => {}, onResponseChunk: () => {} }, options,
      ).then(({ statusCode }) => statusCode, (error: Error) => { failure = error; return error.message; });
      while (!wire) await new Promise((resolve) => setTimeout(resolve, 0));
      const [, respond, chunk] = wire;
      return {
        answer,
        start: () => respond({ requestId: 'early', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) }, { streamingStart: true }),
        askForPayment: () => respond({ requestId: 'early', statusCode: 402, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{"error":"payment_required"}') }, { streamingStart: false }),
        settlePayment: () => settlePayment(),
        end: () => chunk({ requestId: 'early', data: new TextEncoder().encode('data: [DONE]\n\n'), done: true }),
      };
    };
    return { manager, deliver, topUps, send, failure: () => failure };
  };

  it('never tops up for a request that may lock nothing more, also after it was answered or given up', async () => {
    for (const ending of ['streaming', 'answered', 'aborted'] as const) {
      const { deliver, topUps, send } = await payingSession();
      const controller = new AbortController();
      const early = await send({ noNewReserve: true, signal: controller.signal });
      if (ending === 'aborted') controller.abort();
      else early.start();
      if (ending === 'answered') await early.end();
      if (ending !== 'streaming') expect(await early.answer).toBe(ending === 'answered' ? 200 : 'Request early aborted');
      await deliver(9_500_000n, 'early');
      expect(topUps(), ending).toBe(0);
      if (ending === 'streaming') await early.end();

      // Sent again as a normal request, it may.
      const again = await send({});
      again.start();
      await again.end();
      expect(await again.answer).toBe(200);
      await deliver(1_000n, 'early');
      expect(topUps(), ending).toBe(1);
    }
  });

  it('says that a request given up before its answer may still be charged for, as the seller\'s later NeedAuth is paid', async () => {
    const { deliver, topUps, send, failure } = await payingSession();
    const controller = new AbortController();
    const early = await send({ noNewReserve: true, signal: controller.signal });
    controller.abort(new Error('no answer in time'));
    expect(await early.answer).toBe('Request early aborted');
    expect(mayStillBeCharged(failure())).toBe(true);
    await deliver(5_000n, 'early', false);
    expect(topUps()).toBe(0);
  });

  it('tops up for other requests while one that may lock nothing more waits', async () => {
    const { deliver, topUps, send } = await payingSession();
    const early = await send({ noNewReserve: true });
    await deliver(9_500_000n, 'normal');
    expect(topUps()).toBe(1);
    early.start();
    await early.end();
    expect(await early.answer).toBe(200);
  });

  it('answers a NeedAuth that names no request without a top-up until the answer starts', async () => {
    const { deliver, topUps, send } = await payingSession();
    await deliver(6_000_000n, 'before');
    const early = await send({ noNewReserve: true });
    await deliver(900_000n);
    expect(topUps()).toBe(0);
    early.start();
    await deliver(1_000n);
    expect(topUps()).toBe(1);
    await early.end();
    expect(await early.answer).toBe(200);
  });

  it('holds top-ups after an abort until the payment it left running is over', async () => {
    const { deliver, topUps, send } = await payingSession();
    await deliver(6_000_000n, 'before');
    const controller = new AbortController();
    const early = await send({ noNewReserve: true, signal: controller.signal });
    early.askForPayment();
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    expect(await early.answer).toMatch(/aborted/);
    await deliver(900_000n);
    expect(topUps()).toBe(0);
    early.settlePayment();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await deliver(1_000n);
    expect(topUps()).toBe(1);
  });

  it('holds top-ups until the last hold ends, also when one starts or ends while a NeedAuth is being signed', async () => {
    const { manager, deliver, topUps } = await payingSession();
    await deliver(6_000_000n, 'before');

    const releases = [manager.holdTopUps(SELLER), manager.holdTopUps(SELLER)];
    await deliver(900_000n);
    releases[0]!();
    releases[0]!();
    await deliver(1_000n);
    const late = deliver(1_000n);
    releases[1]!();
    await late;
    const early = deliver(1_000n);
    const release = manager.holdTopUps(SELLER);
    await early;
    release();
    expect(topUps()).toBe(0);

    await deliver(1_000n);
    expect(topUps()).toBe(1);
  });
});

describe('BuyerPaymentManager opening reserve', () => {
  it('reports the opening reserve as pending until the seller acknowledges it', async () => {
    const manager = newPaymentManager();
    const mux = { sendSpendingAuth: () => {}, sendReserveAuth: () => {} } as unknown as PaymentMux;

    expect(manager.isOpeningReservePending(SELLER)).toBe(false);
    const channelId = await manager.authorizeSpending(SELLER, mux, 10_000n);
    expect(manager.isOpeningReservePending(SELLER)).toBe(true);
    expect(manager.getConfirmedReserve(SELLER)).toBe(0n);
    await manager.handleAuthAck(SELLER, { channelId });
    expect(manager.isOpeningReservePending(SELLER)).toBe(false);
    expect(manager.getConfirmedReserve(SELLER)).toBeNull();
  });
});

describe('BuyerPaymentNegotiator noNewReserve recovery', () => {
  it('does not sign or resend a reserve top-up during a noNewReserve 402 recovery', async () => {
    const setup = async (spendUsdc: bigint, withExpiredPendingTopUp: boolean) => {
      const store = memoryChannelStore();
      const wallet = Wallet.createRandom();
      const identity = { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), wallet };
      const manager = new BuyerPaymentManager(
        identity,
        {
          rpcUrl: 'http://127.0.0.1:8545',
          depositsContractAddress: `0x${'dd'.repeat(20)}`,
          channelsContractAddress: `0x${'cc'.repeat(20)}`,
          usdcAddress: `0x${'ee'.repeat(20)}`,
          identityRegistryAddress: `0x${'ff'.repeat(20)}`,
          chainId: 31337,
          defaultAuthDurationSecs: 3600,
          maxPerRequestUsdc: 500_000n,
          maxReserveAmountUsdc: 1_000_000n,
          dataDir: '/nonexistent',
        },
        store,
      );
      const depositsClient = {
        getBuyerBalance: async () => ({ available: 5_000_000n, reserved: 1_000_000n, lastActivityAt: 0n }),
      };
      (manager as unknown as { _depositsClient: typeof depositsClient })._depositsClient = depositsClient;
      const channelsClient = {
        getSession: async () => ({
          buyer: wallet.address,
          seller: `0x${SELLER}`,
          deposit: 1_000_000n,
          settled: 0n,
          metadataHash: `0x${'00'.repeat(32)}`,
          deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
          settledAt: 0n,
          closeRequestedAt: 0n,
          status: 1,
        }),
      };
      const negotiator = new BuyerPaymentNegotiator(
        identity,
        manager,
        depositsClient as never,
        channelsClient as never,
        store,
        {},
        { emit: () => true },
      );
      const sent: SpendingAuthPayload[] = [];
      const mux = {
        sendsOver: () => true,
        sendSpendingAuth: (payload: SpendingAuthPayload) => {
          sent.push(payload);
          if (!payload.reserveMaxAmount) {
            queueMicrotask(() => { void manager.handleAuthAck(SELLER, { channelId: payload.channelId }); });
          }
        },
        sendCloseChannelRequest: () => {},
        onAuthAck: () => {},
        onFreeUsageAck: () => {},
        onNeedFreeUsageAuth: () => {},
        onNeedAuth: () => {},
        onCloseChannelResult: () => {},
        onPaymentRequired: () => {},
      } as unknown as PaymentMux;
      (negotiator as unknown as { _muxes: Map<string, PaymentMux> })._muxes.set(SELLER, mux);
      const channelId = await manager.authorizeSpending(SELLER, mux, 10_000n, 1_000_000n);
      await manager.handleAuthAck(SELLER, { channelId });
      manager.recordDeliveredResponse(SELLER, 'prev-1', { costUsdc: spendUsdc });
      await manager.handleNeedAuth(SELLER, {
        channelId,
        requiredCumulativeAmount: spendUsdc.toString(),
        currentAcceptedCumulative: '0',
        deposit: '1000000',
        requestId: 'prev-1',
        lastRequestCost: spendUsdc.toString(),
      }, mux);
      if (withExpiredPendingTopUp) {
        if (!manager.hasPendingReserveAuth(SELLER)) await manager.topUpReserve(SELLER, mux);
        expect(manager.getConfirmedReserve(SELLER)).toBe(1_000_000n);
        const pendingMap = (manager as unknown as { _pendingReserveAuth: Map<string, { deadline: number }> })._pendingReserveAuth;
        const pending = pendingMap.get(SELLER);
        if (pending) pending.deadline = Math.floor(Date.now() / 1000) - 60;
      }
      sent.length = 0;
      const conn: BuyerConnection = { state: ConnectionState.Open, send: () => {}, on: () => {}, off: () => {} };
      return { manager, negotiator, sent, conn };
    };

    const encoder = new TextEncoder();
    const make402 = (body: Record<string, unknown>) => ({
      requestId: 'probe-req',
      statusCode: 402,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify(body)),
    });
    const req = { requestId: 'probe-req', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array(0) };

    // Catch-up within the existing $1.00 reserve must not sign a top-up ReserveAuth.
    const catchUp = await setup(600_000n, false);
    await catchUp.negotiator.handle402(
      make402({ error: 'payment_required', minBudgetPerRequest: '500000', suggestedAmount: '1000000', requiredCumulativeAmount: '700000', reserveMaxAmount: '1000000' }),
      { peerId: SELLER },
      catchUp.conn,
      req,
      true,
    ).catch(() => undefined);
    expect(catchUp.sent.filter((frame) => frame.reserveMaxAmount != null)).toEqual([]);
    expect(catchUp.manager.getReserveCeiling(SELLER)).toBe(1_000_000n);

    // An unmined pending top-up on an exhausted confirmed deposit must not be re-signed or resent.
    const pendingTopUp = await setup(1_000_000n, true);
    await pendingTopUp.negotiator.handle402(
      make402({ error: 'payment_required', minBudgetPerRequest: '10000', suggestedAmount: '1000000' }),
      { peerId: SELLER },
      pendingTopUp.conn,
      req,
      true,
    ).catch(() => undefined);
    expect(pendingTopUp.sent.filter((frame) => frame.reserveMaxAmount != null)).toEqual([]);
  });
});
