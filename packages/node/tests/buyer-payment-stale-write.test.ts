import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AbiCoder, getAddress, hexlify, randomBytes, Wallet, type TypedDataDomain, type TypedDataField } from 'ethers';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore, CHANNEL_STATUS, type StoredChannel } from '../src/payments/channel-store.js';
import type { ChannelsClient, ChannelInfo } from '../src/payments/evm/channels-client.js';
import type { DepositsClient } from '../src/payments/evm/deposits-client.js';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import type { Identity } from '../src/p2p/identity.js';
import type { PeerConnection } from '../src/p2p/connection-manager.js';
import type { PeerInfo } from '../src/types/peer.js';
import { toPeerId } from '../src/types/peer.js';
import type { SerializedHttpResponse, SerializedHttpRequest } from '../src/types/http.js';
import * as codec from '../src/p2p/payment-codec.js';
import { appendWorkerTail, decodeWorkerTail, workerTailProblem } from '@antseed/protocol/worker-attribution';
import { MessageType } from '../src/types/protocol.js';
import { decodeSpendingAuthMetadata, encodeMetadata, getServiceMetadataId, ZERO_METADATA, type SpendingAuthMetadata } from '@antseed/protocol/signatures';
import { computeOneOffChannelPlan, type NeedAuthPayload, type PaymentRequiredPayload, type SpendingAuthPayload } from '@antseed/protocol/messages';

const enc = new TextEncoder();
const SELLER = toPeerId('b'.repeat(40));
const RESERVE = 10_000_000n;
const PRICING = { inputUsdPerMillion: 3, outputUsdPerMillion: 15 };
/** A 1500-unit response: 100 output tokens at $15/M. */
const PROBE = {
  inputBytes: new Uint8Array(0),
  outputBytes: new Uint8Array(0),
  reportedOutputTokens: 100n,
  sellerClaimedCost: 1_500n,
  requestId: 'probe',
};
const OLD_SPENT = 50_000n;
const PLENTY = { available: 10n ** 12n, reserved: 0n };
/** Two 1024x1024 images at $0.004: an 8000-unit request. */
const IMAGE_BILLING = {
  context: {
    sellerPeerId: SELLER,
    provider: 'openai',
    service: 'gpt-image-2',
    serviceApiProtocol: 'openai-images',
    attributes: { model: 'gpt-image-2', size: '1024x1024' },
  },
  requestFacts: { kind: 'image', image: {} },
  tokenPricing: PRICING,
  unitModel: {
    version: 1,
    components: [{ unit: 'output_images', priceUsd: 0.004, match: { size: '1024x1024' } }],
  },
} as never;

interface Gate {
  arrived: Promise<void>;
  arrive(): void;
  opened: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let arrive!: () => void;
  let open!: () => void;
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { arrived, arrive, opened, open };
}

/** A wallet whose next signature waits until the test opens its gate. */
class HeldSigner extends Wallet {
  private _held: Gate | null = null;

  holdNextSignature(): Gate {
    this._held = gate();
    return this._held;
  }

  override async signTypedData(
    domain: TypedDataDomain,
    types: Record<string, TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string> {
    const held = this._held;
    this._held = null;
    if (held) {
      held.arrive();
      await held.opened;
    }
    return super.signTypedData(domain, types, value);
  }
}

function recordingMux(): PaymentMux & { sent: SpendingAuthPayload[] } {
  const mux = {
    sent: [] as SpendingAuthPayload[],
    sendSpendingAuth(payload: SpendingAuthPayload) { mux.sent.push(payload); },
  };
  return mux as unknown as PaymentMux & { sent: SpendingAuthPayload[] };
}

function chainInfo(status: number, deposit: bigint, settled = 0n): ChannelInfo {
  return {
    buyer: '0x' + '11'.repeat(20),
    seller: '0x' + '22'.repeat(20),
    deposit,
    settled,
    metadataHash: '0x' + '00'.repeat(32),
    deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    settledAt: 0n,
    closeRequestedAt: 0n,
    status,
  } as ChannelInfo;
}

const MISSING_ON_CHAIN = {
  ...chainInfo(0, 0n),
  buyer: '0x' + '00'.repeat(20),
  seller: '0x' + '00'.repeat(20),
} as ChannelInfo;

function make402(body: Record<string, unknown>): SerializedHttpResponse {
  return {
    requestId: 'req-402',
    statusCode: 402,
    headers: { 'content-type': 'application/json' },
    body: enc.encode(JSON.stringify({ error: 'payment_required', suggestedAmount: '1000000', ...body })),
  };
}

const REQUEST: SerializedHttpRequest = {
  requestId: 'req-402',
  method: 'POST',
  path: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: enc.encode(JSON.stringify({ model: 'gpt-4', messages: [{ role: 'user', content: 'hi' }] })),
};

const PEER = {
  peerId: SELLER,
  lastSeen: Date.now(),
  providers: ['openai'],
  defaultInputUsdPerMillion: 3,
  defaultOutputUsdPerMillion: 15,
} as PeerInfo;

interface Race {
  oldChannelId: string;
  newChannelId: string;
  outcome: string;
  sentAfterRetire: SpendingAuthPayload[];
}

describe('a payment write that awaited while the seller channel moved on', () => {
  let tempDir: string;
  let identity: Identity;
  let signer: HeldSigner;
  let store: ChannelStore;
  let manager: BuyerPaymentManager;
  let mux: ReturnType<typeof recordingMux>;
  let reserve: bigint;

  function setup(overrides: Partial<BuyerPaymentConfig> = {}): void {
    reserve = overrides.maxReserveAmountUsdc ?? RESERVE;
    store = new ChannelStore(tempDir);
    manager = new BuyerPaymentManager(identity, {
      rpcUrl: 'http://127.0.0.1:8545',
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      channelsContractAddress: '0x' + 'cc'.repeat(20),
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      chainId: 31337,
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: 100_000n,
      maxReserveAmountUsdc: RESERVE,
      dataDir: tempDir,
      ...overrides,
    }, store);
    manager.setSigner(signer);
    vi.spyOn(manager, 'getBalance').mockResolvedValue(PLENTY);
    mux = recordingMux();
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'buyer-stale-write-'));
    const wallet = Wallet.createRandom();
    identity = {
      peerId: toPeerId(wallet.address.slice(2).toLowerCase()),
      privateKey: new Uint8Array(32),
      wallet,
    } as unknown as Identity;
    signer = new HeldSigner(Wallet.createRandom().privateKey);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function openChannel(paymentMux: PaymentMux = mux): Promise<string> {
    const channelId = await manager.authorizeSpending(SELLER, paymentMux, 10_000n, PRICING);
    await manager.handleAuthAck(SELLER, { version: 1, channelId } as never);
    return channelId;
  }

  let paidRequests = 0;

  /** The seller's cost frame for a paid request the buyer sent it: a new request each call, unless `extra` names one. */
  function needAuth(channelId: string, cost: bigint, extra: Partial<NeedAuthPayload> = {}): NeedAuthPayload {
    const requestId = extra.requestId ?? `paid-request-${paidRequests += 1}`;
    manager.recordDeliveredResponse(SELLER, requestId, { costUsdc: cost });
    return {
      channelId,
      requestId,
      requiredCumulativeAmount: (manager.getCumulativeAmount(SELLER) + cost).toString(),
      currentAcceptedCumulative: '0',
      deposit: reserve.toString(),
      lastRequestCost: cost.toString(),
      ...extra,
    } as NeedAuthPayload;
  }

  async function spend(channelId: string, cost: bigint, paymentMux: PaymentMux = mux): Promise<void> {
    await manager.handleNeedAuth(SELLER, needAuth(channelId, cost), paymentMux);
  }

  /** The seller's channel with OLD_SPENT signed on it. */
  async function oldChannel(paymentMux: PaymentMux = mux): Promise<string> {
    const channelId = await openChannel(paymentMux);
    await spend(channelId, OLD_SPENT, paymentMux);
    return channelId;
  }

  function settle(write: Promise<unknown>): Promise<string> {
    return write.then(
      () => 'completed',
      (err: unknown) => String((err as { code?: unknown } | null)?.code ?? 'failed'),
    );
  }

  /**
   * While `write` waits at `held`, retire the seller's channel through the
   * existing retire path and open a new one, then let the write finish.
   */
  async function replaceWhileHeld(
    held: { arrived: Promise<void>; release(): void },
    write: Promise<unknown>,
    oldChannelId: string,
    paymentMux: PaymentMux = mux,
  ): Promise<Race> {
    await held.arrived;
    manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, OLD_SPENT);
    const sentBefore = mux.sent.length;
    const newChannelId = await openChannel(paymentMux);
    held.release();
    const outcome = await settle(write);
    return { oldChannelId, newChannelId, outcome, sentAfterRetire: mux.sent.slice(sentBefore) };
  }

  function heldSignature(): { arrived: Promise<void>; release(): void } {
    const held = signer.holdNextSignature();
    return { arrived: held.arrived, release: held.open };
  }

  /** Retire the seller's channel and adopt a new one, all in one synchronous step. */
  function replaceNow(): string {
    const old = manager.getActiveSession(SELLER)!;
    manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, OLD_SPENT);
    const now = Date.now();
    const replacement: StoredChannel = {
      ...old,
      sessionId: hexlify(randomBytes(32)),
      authMax: '0',
      tokensDelivered: '0',
      previousConsumption: '0',
      requestCount: 0,
      status: CHANNEL_STATUS.ACTIVE,
      settledAt: null,
      settledAmount: null,
      latestSpendingAuthSig: null,
      latestMetadata: null,
      workerCreditDue: null,
      reserveSalt: hexlify(randomBytes(32)),
      initialReserveAmount: reserve.toString(),
      reserveMaxAmount: reserve.toString(),
      reserveAuthPending: false,
      confirmedReserveAmount: reserve.toString(),
      createdAt: old.createdAt + 1,
      updatedAt: now,
    };
    store.upsertChannel(replacement);
    manager.adoptPersistedAuthorization(replacement);
    return replacement.sessionId;
  }

  /** What the new channel looks like after the race, ending with its next per-request signature. */
  async function newChannelAfter(race: Race): Promise<Record<string, unknown>> {
    const reserveCeiling = manager.getReserveCeiling(SELLER);
    const pendingReserve = manager.hasPendingReserveAuth(SELLER);
    const oldChannelStatus = store.getChannel(race.oldChannelId)?.status;
    const sentToOldChannel = race.sentAfterRetire.filter((p) => p.channelId === race.oldChannelId).length;
    let nextSignature: string;
    try {
      manager.recordDeliveredResponse(SELLER, PROBE.requestId, { costUsdc: PROBE.sellerClaimedCost });
      const { payload } = await manager.signPerRequestAuth(SELLER, PROBE);
      const on = payload.channelId === race.newChannelId ? 'new' : payload.channelId === race.oldChannelId ? 'old' : 'other';
      nextSignature = `${on} channel at ${payload.cumulativeAmount}`;
    } catch (err) {
      nextSignature = `none (${String((err as { code?: unknown }).code ?? err)})`;
    }
    return { nextSignature, reserveCeiling, pendingReserve, oldChannelStatus, sentToOldChannel };
  }

  function untouched(): Record<string, unknown> {
    return {
      nextSignature: 'new channel at 1500',
      reserveCeiling: reserve,
      pendingReserve: false,
      oldChannelStatus: CHANNEL_STATUS.SETTLED,
      sentToOldChannel: 0,
    };
  }

  describe('in BuyerPaymentManager', () => {
    beforeEach(() => setup());

    it.each<{ name: string; start: (oldChannelId: string) => Promise<unknown>; outcome: string }>([
      {
        name: 'per-request SpendingAuth (signPerRequestAuth)',
        start: () => manager.signPerRequestAuth(SELLER, { ...PROBE, requestId: 'old-response' }),
        outcome: 'buyer-session-state',
      },
      {
        name: 'NeedAuth (handleNeedAuth)',
        start: (oldChannelId: string) => manager.handleNeedAuth(SELLER, needAuth(oldChannelId, 10_000n), mux),
        outcome: 'completed',
      },
      {
        name: 'catch-up SpendingAuth (extendCurrentSpendingAuth)',
        start: () => manager.extendCurrentSpendingAuth(SELLER, 10_000n, mux, OLD_SPENT + 10_000n, 'req-402'),
        outcome: 'buyer-session-state',
      },
      {
        name: 'resent SpendingAuth (resendCurrentSpendingAuth)',
        start: () => manager.resendCurrentSpendingAuth(SELLER, mux),
        outcome: 'buyer-session-state',
      },
      {
        name: 'reserve top-up (topUpReserve)',
        start: () => manager.topUpReserve(SELLER, mux),
        outcome: 'completed',
      },
      {
        name: 'reserve replay (resendReserveAuth)',
        start: () => manager.resendReserveAuth(SELLER, mux),
        outcome: 'buyer-session-state',
      },
      {
        name: 'close authorization (buildCloseChannelRequest)',
        start: () => manager.buildCloseChannelRequest(SELLER),
        outcome: 'buyer-session-state',
      },
      {
        name: 'close authorization capped at the deposit (buildCloseChannelRequest)',
        start: () => manager.buildCloseChannelRequest(SELLER, { maxCumulative: OLD_SPENT - 1n }),
        outcome: 'buyer-session-state',
      },
    ])('$name held at the signer', async ({ start, outcome }) => {
      const oldChannelId = await oldChannel();
      const held = heldSignature();
      const write = start(oldChannelId);

      const race = await replaceWhileHeld(held, write, oldChannelId);

      expect(await newChannelAfter(race)).toEqual(untouched());
      expect(race.outcome).toBe(outcome);
    });

    it('reserve top-up (topUpReserve) held at the deposit balance read', async () => {
      const oldChannelId = await oldChannel();
      const balance = gate();
      vi.spyOn(manager, 'getBalance').mockImplementationOnce(async () => {
        balance.arrive();
        await balance.opened;
        return PLENTY;
      });
      const write = manager.topUpReserve(SELLER, mux);

      const race = await replaceWhileHeld({ arrived: balance.arrived, release: balance.open }, write, oldChannelId);

      expect(await newChannelAfter(race)).toEqual(untouched());
      expect(race.outcome).toBe('completed');
    });

    it('pending reserve replay (resendPendingReserveAuth) held at the signer', async () => {
      const oldChannelId = await oldChannel();
      await manager.topUpReserve(SELLER, mux);
      const later = Date.now() + 2 * 3_600_000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
      const held = heldSignature();
      const write = manager.resendPendingReserveAuth(SELLER, mux);

      const race = await replaceWhileHeld(held, write, oldChannelId);

      expect(await newChannelAfter(race)).toEqual(untouched());
      expect(race.outcome).toBe('buyer-session-state');
    });

    it('per-request SpendingAuth whose channel is replaced while it is being persisted', async () => {
      const oldChannelId = await oldChannel();
      const commit = store.commitAuthorization.bind(store);
      let newChannelId = '';
      vi.spyOn(store, 'commitAuthorization').mockImplementation((channel, totals) => {
        commit(channel, totals);
        if (!newChannelId && channel.sessionId === oldChannelId) newChannelId = replaceNow();
      });

      const outcome = await settle(manager.signPerRequestAuth(SELLER, { ...PROBE, requestId: 'old-response' }));
      vi.mocked(store.commitAuthorization).mockRestore();

      expect(await newChannelAfter({ oldChannelId, newChannelId, outcome, sentAfterRetire: [] })).toEqual(untouched());
      expect(outcome).toBe('buyer-session-state');
    });

    it('one-off video NeedAuth held at the signer while its channel is retired', async () => {
      const video = {
        context: { sellerPeerId: SELLER, service: 'video-model', provider: 'venice', serviceApiProtocol: 'venice-video', unitLimits: { video_generations: 1 } },
        requestFacts: { kind: 'video', video: { protocol: 'venice-video', action: 'create' } },
        unitModel: { version: 1, components: [{ unit: 'video_generations', priceUsd: 4.2 }] },
        estimatedCostUsdc: 4_200_000n,
      } as never;
      manager.trackRequestBilling('video-request', video);
      const channelId = await manager.openOneOffChannel(SELLER, 'video-request', computeOneOffChannelPlan(4_200_000n, 1_000_000n, 6_500n), mux);
      await manager.handleAuthAck(SELLER, { version: 1, channelId } as never);
      manager.trackVideoJob(SELLER, 'venice-video', 'job-1', video, 'video-request');
      manager.trackVideoRetrieve(SELLER, 'venice-video', 'job-1', 'retrieve-request');
      manager.recordVideoDelivered(SELLER, 'venice-video', 'job-1', 'retrieve-request');
      const spent: string[] = [];
      manager.setSpendListener((event) => { spent.push(event.amountUsdc); });
      const held = signer.holdNextSignature();
      const write = manager.handleNeedAuth(SELLER, {
        channelId,
        requestId: 'retrieve-request',
        requiredCumulativeAmount: '4200000',
        currentAcceptedCumulative: '650000',
        deposit: '4200000',
        lastRequestCost: '4200000',
        inputTokens: '0',
        outputTokens: '0',
        billingUsage: { version: 1, units: { video_generations: '1' } },
      } as NeedAuthPayload, mux);

      await held.arrived;
      manager.retireOneOffChannel(channelId);
      const sentBefore = mux.sent.length;
      held.open();
      await write;

      expect({
        status: store.getChannel(channelId)?.status,
        sentAfterRetire: mux.sent.slice(sentBefore).length,
        spent,
      }).toEqual({ status: CHANNEL_STATUS.SETTLED, sentAfterRetire: 0, spent: [] });
    });
  });

  describe('in BuyerPaymentManager, a NeedAuth waiting for the delivered usage', () => {
    beforeEach(() => setup({ maxReserveAmountUsdc: 200_000n }));

    it('does not top up the new channel', async () => {
      const oldChannelId = await openChannel();
      await spend(oldChannelId, 100_000n);
      await spend(oldChannelId, 100_000n);
      manager.trackRequestBilling('req-image', IMAGE_BILLING);
      const write = manager.handleNeedAuth(SELLER, imageNeedAuth(oldChannelId, 300_000n), mux);

      const race = await replaceWhileHeld({
        arrived: Promise.resolve(),
        release: deliverImages,
      }, write, oldChannelId);

      expect(await newChannelAfter(race)).toEqual(untouched());
      expect(race.outcome).toBe('completed');
    });
  });

  /** The image request's NeedAuth: it waits for the buyer to see the images delivered. */
  function imageNeedAuth(channelId: string, requiredCumulativeAmount: bigint): NeedAuthPayload {
    return needAuth(channelId, 8_000n, {
      requestId: 'req-image',
      requiredCumulativeAmount: requiredCumulativeAmount.toString(),
      inputTokens: '0',
      freshInputTokens: '0',
      cachedInputTokens: '0',
      outputTokens: '0',
      billingUsage: { version: 1, units: { output_images: '2' } },
    } as Partial<NeedAuthPayload>);
  }

  function deliverImages(): void {
    manager.recordObservedUnitUsage('req-image', { units: { output_images: 2 } });
  }

  // NeedAuths for one seller are judged one at a time, in arrival order: a
  // later one waits behind an earlier one held at the usage wait or the signer.
  describe('in BuyerPaymentManager, a NeedAuth that arrives while an earlier one is held', () => {
    beforeEach(() => setup());

    function signedOn(channelId: string, sentBefore: number): Record<string, unknown> {
      return {
        committed: store.getChannel(channelId)?.authMax,
        inMemory: manager.getCumulativeAmount(SELLER),
        sent: mux.sent.slice(sentBefore).map((payload) => payload.cumulativeAmount),
      };
    }

    it('held at the usage wait, signs both in order and leaves the higher cumulative committed and in memory', async () => {
      const channelId = await openChannel();
      const sentBefore = mux.sent.length;
      manager.trackRequestBilling('req-image', IMAGE_BILLING);
      const earlier = manager.handleNeedAuth(SELLER, imageNeedAuth(channelId, 8_000n), mux);
      const later = manager.handleNeedAuth(SELLER, needAuth(channelId, 28_000n), mux);
      deliverImages();
      await Promise.all([earlier, later]);

      expect(signedOn(channelId, sentBefore)).toEqual({ committed: '28000', inMemory: 28_000n, sent: ['8000', '28000'] });
    });

    it('held at the signer, signs both in order and leaves the higher cumulative committed and in memory', async () => {
      const channelId = await openChannel();
      const sentBefore = mux.sent.length;
      const held = signer.holdNextSignature();
      const earlier = manager.handleNeedAuth(SELLER, needAuth(channelId, 8_000n), mux);
      await held.arrived;
      const later = manager.handleNeedAuth(SELLER, needAuth(channelId, 28_000n), mux);
      held.open();
      await Promise.all([earlier, later]);

      expect(signedOn(channelId, sentBefore)).toEqual({ committed: '28000', inMemory: 28_000n, sent: ['8000', '28000'] });
    });

    it('held at the usage wait, a lower later one is stale and nothing lower is signed or reported', async () => {
      const channelId = await openChannel();
      const sentBefore = mux.sent.length;
      const reported: bigint[] = [];
      manager.setSpendListener((event) => { reported.push(BigInt(event.amountUsdc)); });
      manager.trackRequestBilling('req-image', IMAGE_BILLING);
      const earlier = manager.handleNeedAuth(SELLER, imageNeedAuth(channelId, 28_000n), mux);
      const later = manager.handleNeedAuth(SELLER, needAuth(channelId, 20_000n), mux);
      deliverImages();
      await Promise.all([earlier, later]);

      expect({
        ...signedOn(channelId, sentBefore),
        reported: reported.reduce((sum, amount) => sum + amount, 0n),
      }).toEqual({ committed: '28000', inMemory: 28_000n, sent: ['28000'], reported: 28_000n });
    });
  });

  describe('in BuyerPaymentManager, a write that read the cumulative while a higher one was being saved', () => {
    beforeEach(() => setup());

    it.each([
      // Waits behind the commit (same seller lock), then resends that higher authorization.
      { write: 'resent SpendingAuth (resendCurrentSpendingAuth)', start: () => manager.resendCurrentSpendingAuth(SELLER, mux), outcome: 'completed', sent: ['38000', '38000'] },
    ])('$write keeps the higher authorization stored and sends nothing lower', async ({ start, outcome: expected, sent: expectedSent }) => {
      const channelId = await openChannel();
      await spend(channelId, 10_000n);
      const sentBefore = mux.sent.length;
      const commit = store.commitAuthorization.bind(store);
      let write: Promise<string> | null = null;
      vi.spyOn(store, 'commitAuthorization').mockImplementation((channel, totals) => {
        commit(channel, totals);
        if (!write && channel.authMax === '38000') write = settle(start());
      });

      await spend(channelId, 28_000n);
      const outcome = await write;

      const higher = mux.sent.find((payload) => payload.cumulativeAmount === '38000');
      const stored = store.getChannel(channelId);
      expect({
        authMax: stored?.authMax,
        latestSpendingAuthSig: stored?.latestSpendingAuthSig,
        sent: mux.sent.slice(sentBefore).map((payload) => payload.cumulativeAmount),
        outcome,
      }).toEqual({ authMax: '38000', latestSpendingAuthSig: higher?.spendingAuthSig, sent: expectedSent, outcome: expected });
    });
    it('close authorization (buildCloseChannelRequest) waits behind the commit and closes at the higher amount', async () => {
      const channelId = await openChannel();
      await spend(channelId, 10_000n);
      const sentBefore = mux.sent.length;
      const commit = store.commitAuthorization.bind(store);
      let close: ReturnType<typeof manager.buildCloseChannelRequest> | null = null;
      vi.spyOn(store, 'commitAuthorization').mockImplementation((channel, totals) => {
        commit(channel, totals);
        if (!close && channel.authMax === '38000') close = manager.buildCloseChannelRequest(SELLER);
      });

      await spend(channelId, 28_000n);
      const payload = await close!;

      // Same seller lock: it reads the higher amount once that is committed, never the lower one.
      expect(payload.cumulativeAmount).toBe('38000');
      expect(store.getChannel(channelId)?.authMax).toBe('38000');
      expect(store.getChannel(channelId)?.latestSpendingAuthSig).toBe(payload.spendingAuthSig);
      expect(mux.sent.slice(sentBefore).map((sent) => sent.cumulativeAmount)).toEqual(['38000']);
    });
  });

  describe('in BuyerPaymentManager, a reserve write that a SpendingAuth signed past', () => {
    beforeEach(() => setup());

    function heldBalance(): { arrived: Promise<void>; release(): void } {
      const balance = gate();
      vi.spyOn(manager, 'getBalance').mockImplementationOnce(async () => {
        balance.arrive();
        await balance.opened;
        return PLENTY;
      });
      return { arrived: balance.arrived, release: balance.open };
    }

    /** A top-up the seller has not confirmed, whose ReserveAuth a replay must sign again. */
    async function pendingTopUpNearItsDeadline(): Promise<void> {
      await manager.topUpReserve(SELLER, mux);
      const later = Date.now() + 2 * 3_600_000;
      vi.spyOn(Date, 'now').mockReturnValue(later);
    }

    it.each([
      { write: 'reserve top-up (topUpReserve) held at the deposit balance read', before: null, hold: heldBalance, start: () => manager.topUpReserve(SELLER, mux), ceiling: 2n * RESERVE },
      { write: 'reserve top-up (topUpReserve) held at the signer', before: null, hold: heldSignature, start: () => manager.topUpReserve(SELLER, mux), ceiling: 2n * RESERVE },
      { write: 'reserve replay (resendReserveAuth) held at the signer', before: null, hold: heldSignature, start: () => manager.resendReserveAuth(SELLER, mux), ceiling: RESERVE },
      { write: 'pending reserve replay (resendPendingReserveAuth) held at the signer', before: pendingTopUpNearItsDeadline, hold: heldSignature, start: () => manager.resendPendingReserveAuth(SELLER, mux), ceiling: 2n * RESERVE },
    ])('$write is sent and stored over the higher authorization', async ({ before, hold, start, ceiling }) => {
      const channelId = await openChannel();
      await spend(channelId, 10_000n);
      await before?.();
      const held = hold();
      const write = settle(start());
      await held.arrived;
      await spend(channelId, 28_000n);
      const higher = mux.sent.at(-1);
      const sentBefore = mux.sent.length;
      held.release();
      const outcome = await write;

      const reserves = mux.sent.slice(sentBefore);
      const stored = store.getChannel(channelId);
      expect({
        outcome,
        sent: reserves.map(({ cumulativeAmount, reserveMaxAmount }) => ({ cumulativeAmount, reserveMaxAmount })),
        ceiling: manager.getReserveCeiling(SELLER),
        stored: {
          authMax: stored?.authMax,
          latestSpendingAuthSig: stored?.latestSpendingAuthSig,
          reserveMaxAmount: stored?.reserveMaxAmount,
          latestReserveAuthSig: stored?.latestReserveAuthSig,
        },
      }).toEqual({
        outcome: 'completed',
        sent: [{ cumulativeAmount: '38000', reserveMaxAmount: ceiling.toString() }],
        ceiling,
        stored: {
          authMax: '38000',
          latestSpendingAuthSig: higher?.spendingAuthSig,
          reserveMaxAmount: ceiling.toString(),
          latestReserveAuthSig: reserves[0]?.spendingAuthSig,
        },
      });
    });
  });

  describe('in BuyerPaymentNegotiator', () => {
    let conn: PeerConnection;
    let pmux: PaymentMux;
    let channels: { getSession: ReturnType<typeof vi.fn> };
    let deposits: { getBuyerBalance: ReturnType<typeof vi.fn> };
    let negotiator: BuyerPaymentNegotiator;
    let onChain: Map<string, ChannelInfo>;

    function setupNegotiator(overrides: Partial<BuyerPaymentConfig> = {}): void {
      setup(overrides);
      onChain = new Map();
      channels = { getSession: vi.fn(async (channelId: string) => onChain.get(channelId) ?? MISSING_ON_CHAIN) };
      deposits = { getBuyerBalance: vi.fn().mockResolvedValue({ available: 0n, reserved: 1n, lastActivityAt: 0n }) };
      conn = { send: vi.fn() } as unknown as PeerConnection;
      negotiator = new BuyerPaymentNegotiator(
        identity,
        manager,
        deposits as unknown as DepositsClient,
        channels as unknown as ChannelsClient,
        store,
        {},
        { emit: vi.fn() },
      );
      pmux = negotiator.getOrCreatePaymentMux(SELLER, conn);
    }

    /** Run `replaceNow` right after the next call to `method` returns, before its caller resumes. */
    function replaceAfterNext(method: 'reconcileReserveAmount' | 'resendPendingReserveAuth' | 'extendCurrentSpendingAuth' | 'signPerRequestAuth'): { newChannelId: () => string } {
      const original = (manager[method] as (...args: unknown[]) => Promise<unknown>).bind(manager);
      let newChannelId = '';
      vi.spyOn(manager, method).mockImplementationOnce((async (...args: unknown[]) => {
        const result = await original(...args);
        newChannelId = replaceNow();
        return result;
      }) as never);
      return { newChannelId: () => newChannelId };
    }

    async function race(oldChannelId: string, write: Promise<unknown>, replacement: { newChannelId: () => string }): Promise<Race> {
      const outcome = await settle(write);
      return { oldChannelId, newChannelId: replacement.newChannelId(), outcome, sentAfterRetire: [] };
    }

    const promptFor = (channelId: string, required: string) => manager.handleNeedAuth(SELLER, {
      channelId, requiredCumulativeAmount: required, currentAcceptedCumulative: '0', deposit: RESERVE.toString(),
    }, pmux);

    /**
     * A channel with 1000 signed and nothing verified, and a way to send that very SpendingAuth in from outside, as the
     * seller got it on the wire. `sent` are the authorizations sent since; the seller acknowledges each.
     */
    async function withSigned1000() {
      setupNegotiator();
      const channelId = await openChannel(pmux);
      const send = vi.spyOn(pmux, 'sendSpendingAuth');
      await promptFor(channelId, '1000');
      const signed = codec.decodeSpendingAuth(codec.encodeSpendingAuth(send.mock.calls.at(-1)![0]));
      expect(signed).toMatchObject({ channelId, cumulativeAmount: '1000' });
      const sent: SpendingAuthPayload[] = [];
      send.mockImplementation((payload) => {
        sent.push(codec.decodeSpendingAuth(codec.encodeSpendingAuth(payload)));
        void manager.handleAuthAck(SELLER, { version: 1, channelId: payload.channelId } as never);
      });
      const apply = (id: string, changed: Partial<SpendingAuthPayload> = {}) =>
        negotiator.applyExternalSpendingAuth(PEER, conn, btoa(JSON.stringify({ ...signed, channelId: id, ...changed })));
      return { channelId, apply, sent };
    }

    it.each(['before it', 'while it is stored'])('an external authorization for the same channel keeps what is known of it, with an answer refused %s', async (order) => {
      const { channelId, apply } = await withSigned1000();
      const refuse = () => manager.recordDeliveredResponse(SELLER, 'wrong', { costUsdc: 0n, refused: 'all' });
      manager.recordDeliveredResponse(SELLER, 'owed', { costUsdc: 1_500n });
      if (order === 'before it') refuse();
      else {
        const commit = store.commitAuthorization.bind(store);
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((...args) => {
          refuse();
          return commit(...args);
        });
      }

      await apply(channelId);
      expect(manager.getVerifiedCost(SELLER)).toBe(0n);
      expect(JSON.parse(store.getChannel(channelId)!.workerCreditDue!)).toMatchObject({ verifiedCost: '0', cumulative: '1000', refused: true });
      await promptFor(channelId, '41000');
      expect(manager.getCumulativeAmount(SELLER)).toBe(1_000n);
      // The answer received before is still owed.
      await manager.extendCurrentSpendingAuth(SELLER, 1n, pmux, 41_000n);
      expect(manager.getCumulativeAmount(SELLER)).toBe(1_500n);

      // Another channel's total holds none of it.
      manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, 1_500n);
      const other = hexlify(randomBytes(32));
      await apply(other);
      expect(manager.getActiveSession(SELLER)?.sessionId).toBe(other);
      expect(manager.getVerifiedCost(SELLER)).toBe(1_000n);
      await promptFor(other, '2000');
      expect(manager.getCumulativeAmount(SELLER)).toBe(2_000n);
    });

    describe('an external authorization', () => {
      const upper = (id: string) => `0x${id.slice(2).toUpperCase()}`;
      const prompt = promptFor;
      const refuse = () => manager.recordDeliveredResponse(SELLER, 'wrong', { costUsdc: 0n, refused: 'all' });

      it.each([
        ['active', false],
        ['adopted once more before', true],
      ])('names the same channel in upper case hex: %s', async (_name, readopted) => {
        const { channelId, apply, sent } = await withSigned1000();
        refuse();
        if (readopted) manager.adoptPersistedAuthorization(store.getChannel(channelId)!);
        await apply(upper(channelId));
        expect(sent.map((payload) => payload.channelId)).toEqual([channelId]);
        expect(store.getChannel(upper(channelId))).toBeNull();
        expect(manager.getActiveSession(SELLER)?.sessionId).toBe(channelId);
        expect(manager.getVerifiedCost(SELLER)).toBe(0n);
        await prompt(channelId, '41000');
        expect(manager.getCumulativeAmount(SELLER)).toBe(1_000n);
      });

      it('keeps the refusal of a channel stored in upper case hex, named in lower case', async () => {
        const { channelId, apply } = await withSigned1000();
        const row = store.getChannel(channelId)!;
        manager.retireSession(SELLER, CHANNEL_STATUS.GHOST);
        const stored = upper(hexlify(randomBytes(32)));
        const adopted = { ...row, sessionId: stored, status: CHANNEL_STATUS.ACTIVE, workerCreditDue: null };
        store.upsertChannel(adopted);
        manager.adoptPersistedAuthorization(adopted);
        refuse();
        await apply(stored.toLowerCase());
        expect(manager.getActiveSession(SELLER)?.sessionId).toBe(stored);
        await prompt(stored, '41000');
        expect(manager.getCumulativeAmount(SELLER)).toBe(1_000n);
      });

      it.each([
        ['before the store shows it, on the channel before', false],
        ['once the store shows it, before its commit returns', true],
      ])('for a new channel, with answers that arrive %s', async (_name, visible) => {
        const { apply } = await withSigned1000();
        const commit = store.commitAuthorization.bind(store);
        const answers = () => {
          manager.recordAndPersistTokens(SELLER, 11, 100);
          manager.recordDeliveredResponse(SELLER, 'owed', { costUsdc: 1_500n });
          refuse();
        };
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
          await Promise.resolve();
          if (!visible) answers();
          commit(...args);
          if (visible) answers();
          await Promise.resolve();
        }) as never);
        const next = hexlify(randomBytes(32));
        await apply(next);

        manager.recordAndPersistTokens(SELLER, 7, 3);
        const [input, output, requests] = visible ? [18, 103, 2] : [7, 3, 1];
        expect(manager.getResponseTokenTotals(SELLER)).toEqual({ input, output, requests });
        expect(store.getChannel(next)).toMatchObject({ tokensDelivered: `${input}`, previousConsumption: `${output}`, requestCount: requests });
        expect(manager.getVerifiedCost(SELLER)).toBe(1_000n);
        await prompt(next, '41000');
        expect(manager.getCumulativeAmount(SELLER)).toBe(visible ? 1_000n : 41_000n);
        if (!visible) return;
        expect(JSON.parse(store.getChannel(next)!.workerCreditDue!)).toMatchObject({ refused: true });
        await manager.extendCurrentSpendingAuth(SELLER, 1n, pmux, 41_000n);
        expect(manager.getCumulativeAmount(SELLER)).toBe(2_500n);
      });

      it.each([['the same channel', true], ['a new channel', false]])('for %s is dropped when another replaced it while it was stored', async (_name, same) => {
        const { channelId, apply, sent } = await withSigned1000();
        const commit = store.commitAuthorization.bind(store);
        let replacement = '';
        vi.spyOn(store, 'commitAuthorization').mockImplementationOnce((async (...args: Parameters<typeof commit>) => {
          commit(...args);
          manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, 1_000n);
          replacement = await openChannel(pmux);
        }) as never);

        await expect(apply(same ? channelId : hexlify(randomBytes(32)))).rejects.toMatchObject({ code: 'buyer-session-state' });
        expect(manager.getActiveSession(SELLER)?.sessionId).toBe(replacement);
        expect(manager.getCumulativeAmount(SELLER)).toBe(0n);
        expect(manager.getVerifiedCost(SELLER)).toBe(0n);
        expect(sent.map((payload) => payload.channelId)).toEqual([replacement]);
      });

      const refused = { code: 'buyer-session-state' };
      /** Starts a replay that waits, `at` one of its two waits, until `release`. */
      const replayHeld = async (at: string, channelId: string, apply: (id: string) => Promise<void>) => {
        const held = at === 'the address lookup' ? gate() : signer.holdNextSignature();
        let advance: Promise<unknown> = Promise.resolve();
        if (at === 'the address lookup') {
          vi.spyOn(negotiator as unknown as { _resolveSellerAddr(): Promise<string> }, '_resolveSellerAddr').mockImplementationOnce(async () => {
            held.arrive();
            await held.opened;
            return '0x' + '22'.repeat(20);
          });
        } else advance = prompt(channelId, '41000');
        const replay = apply(channelId).then(() => 'applied', (error: { code?: string }) => error.code);
        await held.arrived;
        return { advance, outcome: async () => { held.open(); await advance; return replay; } };
      };

      it('is refused, with nothing stored, when more was signed while it waited', async () => {
        const { channelId, apply, sent } = await withSigned1000();
        const { outcome } = await replayHeld('a signature', channelId, apply);
        expect(await outcome()).toBe(refused.code);
        expect(sent.map((payload) => payload.cumulativeAmount)).toEqual(['41000']);
        expect(manager.getCumulativeAmount(SELLER)).toBe(41_000n);
        expect(manager.latestSpendingAuth(SELLER)).toMatchObject({ cumulativeAmount: '41000', signature: sent[0]!.spendingAuthSig });
      });

      it('is refused at the amount already signed when that one credits more to workers, not when it is that one', async () => {
        const { channelId, apply, sent } = await withSigned1000();
        await apply(channelId);
        expect(sent).toHaveLength(1);
        const row = store.getChannel(channelId)!;
        const newer = {
          ...row, latestSpendingAuthSig: '0x' + '33'.repeat(65),
          latestMetadata: encodeMetadata({ ...ZERO_METADATA, workers: [{ worker: '0x' + '44'.repeat(20), cumulativeAmount: 1_000n }] }),
        };
        store.upsertChannel(newer);
        await expect(apply(channelId)).rejects.toMatchObject(refused);
        expect(store.getChannel(channelId)).toMatchObject({ latestSpendingAuthSig: newer.latestSpendingAuthSig, latestMetadata: newer.latestMetadata });
        expect(sent).toHaveLength(1);
      });

      const A = '0x' + '44'.repeat(20);
      const B = '0x' + '55'.repeat(20);
      const credited = (a: bigint, b: bigint) => encodeMetadata({
        ...ZERO_METADATA, workers: [{ worker: A, cumulativeAmount: a }, { worker: B, cumulativeAmount: b }].filter((entry) => entry.cumulativeAmount > 0n),
      });
      const cachedInput = (tokens: bigint) => encodeMetadata({
        ...ZERO_METADATA,
        services: [{
          serviceId: getServiceMetadataId('chat'), cumulativeAmount: 0n, cumulativeInputTokens: 0n, cumulativeCachedInputTokens: tokens,
          cumulativeOutputTokens: 0n, cumulativeRequestCount: 0n, cumulativeOutputImages: 0n,
        }],
      });
      it.each<[string, string, string, string, 'refused' | 'applied']>([
        ['moves credit from one worker to another', credited(600n, 400n), credited(400n, 600n), '1000', 'refused'],
        ['moves credit from one worker to another, for more', credited(600n, 400n), credited(400n, 1_600n), '2000', 'refused'],
        ['leaves a credited worker out, for more', credited(600n, 400n), credited(2_000n, 0n), '2000', 'refused'],
        ['credits more to workers than it signs', credited(600n, 400n), credited(1_600n, 401n), '2000', 'refused'],
        ['credits every worker at least as much, for more', credited(600n, 400n), credited(600n, 1_400n), '2000', 'applied'],
        ['spells the same credit in upper case', credited(600n, 400n), upper(credited(600n, 400n)), '1000', 'applied'],
        ['counts less cached input', cachedInput(5n), cachedInput(4n), '1000', 'refused'],
        ['counts more cached input', cachedInput(5n), cachedInput(6n), '1000', 'applied'],
      ])('that %s', async (_name, held, metadata, cumulativeAmount, expected) => {
        const { channelId, apply, sent } = await withSigned1000();
        store.upsertChannel({ ...store.getChannel(channelId)!, latestMetadata: held });
        const before = store.getChannel(channelId)!;
        const outcome = await apply(channelId, { metadata, cumulativeAmount, spendingAuthSig: '0x' + '33'.repeat(65) })
          .then(() => 'applied', (error: { code?: string }) => (error.code === refused.code ? 'refused' : error.code));
        expect(outcome).toBe(expected);
        expect(sent).toHaveLength(expected === 'applied' ? 1 : 0);
        if (expected === 'refused') expect(store.getChannel(channelId)).toEqual(before);
        else expect(manager.latestSpendingAuth(SELLER)).toMatchObject({ cumulativeAmount, signature: '0x' + '33'.repeat(65) });
      });

      /** The usage signed last, in all and for its one service. */
      const signedUsage = () => {
        const pick = ({ cumulativeInputTokens, cumulativeOutputTokens, cumulativeRequestCount }: Omit<SpendingAuthMetadata, 'services'>) =>
          [cumulativeInputTokens, cumulativeOutputTokens, cumulativeRequestCount].map(Number);
        const { services, ...total } = decodeSpendingAuthMetadata(manager.latestSpendingAuth(SELLER)!.metadata);
        return { total: pick(total), services: services.map(pick) };
      };
      /** The seller bills the response recorded as `owed`: 11 input and 100 output tokens. */
      const billOwed = (channelId: string, required: string) => {
        manager.trackRequestService('owed', 'chat');
        return manager.handleNeedAuth(SELLER, {
          channelId, requestId: 'owed', requiredCumulativeAmount: required, currentAcceptedCumulative: '1000', deposit: RESERVE.toString(),
          lastRequestCost: '1533', inputTokens: '11', outputTokens: '100',
        }, pmux);
      };
      const receiveOwed = () => {
        manager.recordDeliveredResponse(SELLER, 'owed', {
          costUsdc: 1_533n, service: 'chat', usage: { inputTokens: 11n, cachedInputTokens: 0n, outputTokens: 100n },
        });
        manager.recordAndPersistTokens(SELLER, 11, 100);
      };

      const receiveFree = (unitUsage?: { units: { output_images: number } }) => manager.recordDeliveredResponse(SELLER, 'free', {
        costUsdc: 0n, service: 'chat', usage: { inputTokens: 0n, cachedInputTokens: 0n, outputTokens: 0n, ...(unitUsage ? { unitUsage } : {}) },
      });

      it.each([['without a replay', 0], ['after a replay', 1], ['after two replays', 2]])('counts an answer still to be billed once in what is signed: %s', async (_name, replays) => {
        const { channelId, apply } = await withSigned1000();
        receiveOwed();
        for (let i = 0; i < replays; i += 1) await apply(channelId);
        expect(manager.getResponseTokenTotals(SELLER)).toEqual({ input: 11, output: 100, requests: 1 });
        await billOwed(channelId, '1533');
        expect(manager.getCumulativeAmount(SELLER)).toBe(1_533n);
        expect(signedUsage()).toEqual({ total: [11, 100, 1], services: [[11, 100, 1]] });
        expect(store.getChannel(channelId)).toMatchObject({ tokensDelivered: '11', previousConsumption: '100', requestCount: 1 });
        expect(manager.getResponseTokenTotals(SELLER)).toEqual({ input: 11, output: 100, requests: 1 });
      });

      const usage = { cumulativeInputTokens: 50n, cumulativeOutputTokens: 60n, cumulativeRequestCount: 2n, cumulativeOutputImages: 0n };
      /** Signs more, for 50 input and 60 output tokens in 2 requests. */
      const newer = {
        cumulativeAmount: '2000', spendingAuthSig: '0x' + '33'.repeat(65),
        metadata: encodeMetadata({
          ...usage, services: [{ serviceId: getServiceMetadataId('chat'), cumulativeAmount: 2_000n, cumulativeCachedInputTokens: 7n, ...usage }],
        }),
      };
      const restart = () => {
        store.close();
        setup();
      };

      it.each<[string, Partial<SpendingAuthPayload>, (channelId: string) => unknown]>([
        ['signs more, with an answer still to be billed', newer, receiveOwed],
        ['counts more at the same amount, with an answer still to be billed', { ...newer, cumulativeAmount: '1000' }, receiveOwed],
        ['signs more, with an answer whose cost is counted and whose usage is not', newer, async (channelId) => {
          manager.recordDeliveredResponse(SELLER, 'covered', { costUsdc: 453n, usage: { inputTokens: 1n, cachedInputTokens: 0n, outputTokens: 30n } });
          await manager.handleNeedAuth(SELLER, {
            channelId, requestId: 'covered', requiredCumulativeAmount: '453', currentAcceptedCumulative: '0', deposit: RESERVE.toString(),
            lastRequestCost: '453', inputTokens: '1', outputTokens: '30',
          }, pmux);
          expect(manager.getVerifiedCost(SELLER)).toBe(453n);
        }],
        ...([['signs more', newer], ['counts more at the same amount', { ...newer, cumulativeAmount: '1000' }]] as const).flatMap(([how, proof]) => [
          [`${how}, with a free image still to be counted`, proof, () => receiveFree({ units: { output_images: 1 } })],
          [`${how}, with a free answer without tokens still to be counted`, proof, () => receiveFree()],
        ] as [string, Partial<SpendingAuthPayload>, () => void][]),
      ])('is refused with nothing stored when it %s', async (_name, changed, receive) => {
        const { channelId, apply, sent } = await withSigned1000();
        await receive(channelId);
        const before = store.getChannel(channelId);
        await expect(apply(channelId, changed)).rejects.toMatchObject(refused);
        expect(store.getChannel(channelId)).toEqual(before);
        expect(manager.getCumulativeAmount(SELLER)).toBe(1_000n);
        expect(sent).toEqual([]);
        // The one signed last still goes through.
        await apply(channelId);
        expect(sent).toHaveLength(1);
      });

      it('that signs more is taken beside an answer refused whole and an attempt cut off with nothing known of it', async () => {
        const { channelId, apply } = await withSigned1000();
        manager.recordDeliveredResponse(SELLER, 'wrong', { costUsdc: 0n, refused: 'all', usage: { inputTokens: 1n, cachedInputTokens: 0n, outputTokens: 1n } });
        manager.recordDeliveredResponse(SELLER, 'cut', { costUsdc: 0n, cutOff: true });
        await apply(channelId, newer);
        expect(manager.getCumulativeAmount(SELLER)).toBe(2_000n);
      });

      it('that signs more is taken beside an answer the seller billed nothing for, unless another is still to be counted', async () => {
        const { channelId, apply } = await withSigned1000();
        receiveOwed();
        await manager.handleNeedAuth(SELLER, {
          channelId, requestId: 'owed', requiredCumulativeAmount: '1000', currentAcceptedCumulative: '1000', deposit: RESERVE.toString(),
          lastRequestCost: '0', inputTokens: '0', outputTokens: '0',
        }, pmux);
        manager.recordDeliveredResponse(SELLER, 'other', { costUsdc: 1n });
        await expect(apply(channelId, newer)).rejects.toMatchObject(refused);
        // The seller bills nothing for that one either.
        await manager.handleNeedAuth(SELLER, {
          channelId, requestId: 'other', requiredCumulativeAmount: '1000', currentAcceptedCumulative: '1000', deposit: RESERVE.toString(), lastRequestCost: '0',
        }, pmux);
        await apply(channelId, newer);
        await apply(channelId, newer);
        expect(manager.getCumulativeAmount(SELLER)).toBe(2_000n);
      });

      it.each([['a bill', false], ['a bill, and with a restart', true]])('that counts an answer the seller billed nothing for is the last word on it: %s that comes later counts it no second time', async (_name, restarted) => {
        const { channelId, apply } = await withSigned1000();
        receiveOwed();
        const bill = (required: string, cost: string) => manager.handleNeedAuth(SELLER, {
          channelId, requestId: 'owed', requiredCumulativeAmount: required, currentAcceptedCumulative: '1000', deposit: RESERVE.toString(),
          lastRequestCost: cost, inputTokens: cost === '0' ? '0' : '11', outputTokens: cost === '0' ? '0' : '100',
        }, pmux);
        await bill('1000', '0');
        const usage = { cumulativeInputTokens: 11n, cumulativeOutputTokens: 100n, cumulativeRequestCount: 1n, cumulativeOutputImages: 0n };
        await apply(channelId, {
          cumulativeAmount: '1533', spendingAuthSig: '0x' + '33'.repeat(65),
          metadata: encodeMetadata({ ...usage, services: [{ serviceId: getServiceMetadataId('chat'), cumulativeAmount: 1_533n, cumulativeCachedInputTokens: 0n, ...usage }] }),
        });
        manager.trackRequestService('owed', 'chat');
        await bill('1533', '1533');
        // Also one that puts the charge on top.
        await bill('3066', '1533');
        await manager.signPerRequestAuth(SELLER, {
          requestId: 'owed', service: 'chat', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), reportedInputTokens: 11n, reportedOutputTokens: 100n,
        });
        if (restarted) restart();
        expect(signedUsage()).toEqual({ total: [11, 100, 1], services: [[11, 100, 1]] });
        expect(manager.getCumulativeAmount(SELLER)).toBe(1_533n);
        expect(manager.getResponseTokenTotals(SELLER)).toEqual({ input: 11, output: 100, requests: 1 });
      });

      it('sent again, which signs no more, leaves an answer the seller billed nothing for open to a bill', async () => {
        const { channelId, apply } = await withSigned1000();
        receiveOwed();
        await manager.handleNeedAuth(SELLER, {
          channelId, requestId: 'owed', requiredCumulativeAmount: '1000', currentAcceptedCumulative: '1000', deposit: RESERVE.toString(), lastRequestCost: '0',
        }, pmux);
        await apply(channelId);
        await billOwed(channelId, '1533');
        expect(manager.getCumulativeAmount(SELLER)).toBe(1_533n);
        expect(signedUsage()).toEqual({ total: [11, 100, 1], services: [[11, 100, 1]] });
      });

      /** The channel's SpendingAuth stands as it was signed, through a reserve sent again and a restart. */
      const expectProofKept = async (channelId: string, proof: { cumulativeAmount: string; metadata: string; signature: string }) => {
        const expected = { channelId, ...proof };
        expect(manager.latestSpendingAuth(SELLER)).toEqual(expected);
        await manager.resendReserveAuth(SELLER, mux);
        expect(manager.latestSpendingAuth(SELLER)).toEqual(expected);
        restart();
        await manager.resendReserveAuth(SELLER, mux);
        expect(manager.latestSpendingAuth(SELLER)).toEqual(expected);
      };

      it('that adds a service, and no usage in all, is what goes on: in a reserve sent again, over a restart and in the next signing', async () => {
        const { channelId, apply } = await withSigned1000();
        const none = { cumulativeInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 0n, cumulativeOutputImages: 0n };
        const serviceId = getServiceMetadataId('chat');
        const metadata = encodeMetadata({ ...ZERO_METADATA, services: [{ serviceId, cumulativeAmount: 2_000n, cumulativeCachedInputTokens: 0n, ...none }] });
        const signature = '0x' + '33'.repeat(65);
        await apply(channelId, { cumulativeAmount: '2000', metadata, spendingAuthSig: signature });
        await manager.resendCurrentSpendingAuth(SELLER, mux);
        expect(mux.sent.at(-1)!.metadata).toBe(metadata);
        await apply(channelId, { cumulativeAmount: '3000', metadata, spendingAuthSig: signature });
        await expectProofKept(channelId, { cumulativeAmount: '3000', metadata, signature });
        expect(store.getMetadataServiceTotals(channelId)).toMatchObject([{ serviceId, cumulativeAmount: 2_000n }]);
      });

      /** Metadata of a version this buyer does not read, crediting worker A 500. */
      const olderVersion = appendWorkerTail(
        AbiCoder.defaultAbiCoder().encode(Array(8).fill('uint256'), [3, 0, 0, 0, 0, 0, 0, 0]), [{ worker: A, cumulativeAmount: 500n }],
      );

      it('that signs more in metadata of an older version goes on the same with and without a restart', async () => {
        const next: SpendingAuthPayload[] = [];
        for (const restarted of [false, true]) {
          const { channelId, apply } = await withSigned1000();
          await apply(channelId, newer);
          manager.recordAndPersistTokens(SELLER, 11, 100);
          await apply(channelId, { cumulativeAmount: '3000', metadata: olderVersion, spendingAuthSig: '0x' + '44'.repeat(65) });
          if (restarted) restart();
          await manager.resendCurrentSpendingAuth(SELLER, mux);
          next.push(mux.sent.at(-1)!);
          expect(signedUsage().total).toEqual([11, 100, 1]);
          manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, 3_000n);
        }
        expect(next.map(({ cumulativeAmount }) => cumulativeAmount)).toEqual(['3000', '3000']);
        expect(next[1]!.metadata).toBe(next[0]!.metadata);
        expect(decodeWorkerTail(next[0]!.metadata)).toEqual([{ worker: getAddress(A), cumulativeAmount: 500n }]);
      });

      it('stored metadata that is no metadata keeps no channel from loading', async () => {
        const { channelId } = await withSigned1000();
        const other = 'c'.repeat(40);
        const channel = store.getChannel(channelId)!;
        store.upsertChannel({ ...channel, sessionId: hexlify(randomBytes(32)), peerId: other, latestMetadata: '0x123' });
        store.upsertChannel({ ...channel, latestMetadata: credited(500n, 0n) });
        restart();
        expect(manager.getCumulativeAmount(other)).toBe(1_000n);
        expect(manager.getCumulativeAmount(SELLER)).toBe(1_000n);
        await manager.resendCurrentSpendingAuth(SELLER, mux);
        expect(decodeWorkerTail(mux.sent.at(-1)!.metadata)).toEqual([{ worker: getAddress(A), cumulativeAmount: 500n }]);
      });

      it('metadata of an older version keeps its worker credit over a restart, and its signature through a reserve sent again', async () => {
        const { channelId } = await withSigned1000();
        const metadata = olderVersion;
        expect(() => decodeSpendingAuthMetadata(metadata)).toThrow('version 3');
        store.upsertChannel({ ...store.getChannel(channelId)!, latestMetadata: metadata });
        restart();
        const { signature } = manager.latestSpendingAuth(SELLER)!;
        await expectProofKept(channelId, { cumulativeAmount: '1000', metadata, signature });
        // Signed anew in the current version, it still credits the worker.
        await manager.resendCurrentSpendingAuth(SELLER, mux);
        expect(decodeSpendingAuthMetadata(mux.sent.at(-1)!.metadata).workers).toEqual([{ worker: getAddress(A), cumulativeAmount: 500n }]);
      });

      it('sent again keeps the services stored for metadata that lists none, over a restart too', async () => {
        const { channelId, apply } = await withSigned1000();
        const stored = decodeSpendingAuthMetadata(newer.metadata).services;
        store.replaceMetadataServiceTotals(channelId, stored);
        await apply(channelId);
        expect(store.getMetadataServiceTotals(channelId)).toMatchObject([{ serviceId: getServiceMetadataId('chat'), cumulativeCachedInputTokens: 7n }]);
        restart();
        await manager.resendCurrentSpendingAuth(SELLER, mux);
        expect(decodeSpendingAuthMetadata(mux.sent.at(-1)!.metadata).services).toEqual(stored);
      });

      it.each([['still to be billed', false], ['beside usage signed elsewhere', true]])('response counters stand when a SpendingAuth is sent again, over two restarts: an answer %s', async (_name, imported) => {
        const { channelId, apply } = await withSigned1000();
        if (imported) await apply(channelId, newer);
        receiveOwed();
        for (let i = 0; i < 2; i += 1) {
          await manager.resendCurrentSpendingAuth(SELLER, mux);
          expect(store.getChannel(channelId)).toMatchObject({ tokensDelivered: '11', previousConsumption: '100', requestCount: 1 });
          expect(signedUsage().total).toEqual(imported ? [50, 60, 2] : [0, 0, 0]);
          // The services' totals are of what is signed, which can be more than was received here.
          expect(store.getMetadataServiceTotals(channelId).map(({ cumulativeRequestCount }) => cumulativeRequestCount)).toEqual(imported ? [2n] : []);
          restart();
          expect(manager.getResponseTokenTotals(SELLER)).toEqual({ input: 11, output: 100, requests: 1 });
        }
      });

      it('that signs more is taken once the answer was billed', async () => {
        const { channelId, apply } = await withSigned1000();
        receiveOwed();
        await expect(apply(channelId, newer)).rejects.toMatchObject(refused);
        await billOwed(channelId, '1533');
        await apply(channelId, newer);
        expect(manager.getCumulativeAmount(SELLER)).toBe(2_000n);
        expect(signedUsage()).toEqual({ total: [50, 60, 2], services: [[50, 60, 2]] });
      });

      it('that signs more keeps its usage over a restart, in a resend and with the next answer', async () => {
        const { channelId, apply } = await withSigned1000();
        await apply(channelId, newer);
        restart();
        expect(manager.getCumulativeTokens(SELLER)).toEqual({ inputTokens: 50n, outputTokens: 60n });
        await manager.resendCurrentSpendingAuth(SELLER, mux);
        expect(mux.sent.at(-1)).toMatchObject({ cumulativeAmount: '2000', metadata: newer.metadata });
        manager.recordDeliveredResponse(SELLER, 'owed', {
          costUsdc: 1_533n, service: 'chat', sentPricing: PRICING, usage: { inputTokens: 11n, cachedInputTokens: 0n, outputTokens: 100n },
        });
        await billOwed(channelId, '3533');
        expect(signedUsage()).toEqual({ total: [61, 160, 3], services: [[61, 160, 3]] });
        expect(decodeSpendingAuthMetadata(manager.latestSpendingAuth(SELLER)!.metadata).services[0]!.cumulativeCachedInputTokens).toBe(7n);
      });

      it('an answer still to be billed at a restart is in the response counters, not in what is signed', async () => {
        const { channelId } = await withSigned1000();
        receiveOwed();
        restart();
        expect(manager.getResponseTokenTotals(SELLER)).toEqual({ input: 11, output: 100, requests: 1 });
        const metadata = store.getChannel(channelId)!.latestMetadata;
        expect(metadata).toEqual(expect.any(String));
        await manager.resendCurrentSpendingAuth(SELLER, mux);
        expect(mux.sent.at(-1)!.metadata).toBe(metadata);
        expect(signedUsage()).toEqual({ total: [0, 0, 0], services: [] });
      });

      it.each<[string, (channelId: string) => Promise<unknown>]>([
        ['the reserve is sent again', () => manager.resendReserveAuth(SELLER, pmux)],
        ['the reserve is sent again and acknowledged', async (channelId) => {
          await manager.resendReserveAuth(SELLER, pmux);
          await manager.handleAuthAck(SELLER, { version: 1, channelId } as never);
        }],
        ['a top-up is signed and sent again', async (channelId) => {
          onChain.set(channelId, chainInfo(1, RESERVE));
          await manager.topUpReserve(SELLER, pmux);
          await manager.resendPendingReserveAuth(SELLER, pmux);
        }],
        ['the deposit is read', () => manager.reconcileReserveAmount(SELLER, RESERVE)],
      ])('response counters stand when %s', async (_name, change) => {
        const { channelId } = await withSigned1000();
        receiveOwed();
        await change(channelId);
        expect(store.getChannel(channelId)).toMatchObject({ tokensDelivered: '11', previousConsumption: '100', requestCount: 1 });
        expect(manager.getResponseTokenTotals(SELLER)).toEqual({ input: 11, output: 100, requests: 1 });
      });

      it('that credits one worker leaves the next worker what it signs past that, and no more', async () => {
        const { channelId, apply } = await withSigned1000();
        await apply(channelId, { cumulativeAmount: '1533', metadata: credited(1_533n, 0n), spendingAuthSig: '0x' + '33'.repeat(65) });
        const proofs: SpendingAuthPayload[] = [];
        vi.spyOn(pmux, 'sendSpendingAuth').mockImplementation((payload) => { proofs.push(payload); });
        const answer = { inputTokens: 11n, cachedInputTokens: 0n, outputTokens: 100n };
        const billB = (required: string) => manager.handleNeedAuth(SELLER, {
          channelId, requestId: 'b', requiredCumulativeAmount: required, currentAcceptedCumulative: '1533', deposit: RESERVE.toString(),
          lastRequestCost: '1533', inputTokens: '11', outputTokens: '100',
        }, pmux);
        manager.markWorkerSeller(SELLER);
        manager.recordWorkerAttribution(SELLER, 'b', B);
        manager.recordDeliveredResponse(SELLER, 'b', { costUsdc: 1_533n, usage: answer });
        manager.recordWorkerDelivery(SELLER, 'b', answer);
        manager.recordAndPersistTokens(SELLER, 11, 100);
        await billB('1533');
        await manager.signPerRequestAuth(SELLER, { ...PROBE, sellerClaimedCost: 1_533n, reportedInputTokens: 11n, requestId: 'b' });
        await manager.buildCloseChannelRequest(SELLER);
        // All that is signed is the first worker's: the second one's credit stays owed, over a restart too.
        expect(decodeWorkerTail(manager.latestSpendingAuth(SELLER)!.metadata)).toEqual([{ worker: getAddress(A), cumulativeAmount: 1_533n }]);
        // Whether an authorization that signs more pays it already cannot be told.
        await expect(apply(channelId, { cumulativeAmount: '5000', metadata: credited(1_533n, 1_533n) })).rejects.toMatchObject(refused);
        const sentBefore = proofs.length;
        restart();
        await manager.handleNeedAuth(SELLER, {
          channelId, requiredCumulativeAmount: '3066', currentAcceptedCumulative: '1533', deposit: RESERVE.toString(),
        }, mux);
        proofs.push(...mux.sent);
        expect(proofs.length).toBeGreaterThan(sentBefore);
        expect(proofs.at(-1)!.cumulativeAmount).toBe('3066');
        expect(decodeWorkerTail(proofs.at(-1)!.metadata)).toEqual([
          { worker: getAddress(A), cumulativeAmount: 1_533n }, { worker: getAddress(B), cumulativeAmount: 1_533n },
        ]);
        // The prompt that paid it brought no answer.
        expect(store.getChannel(channelId)).toMatchObject({ tokensDelivered: '11', previousConsumption: '100', requestCount: 1 });
        let floor = decodeWorkerTail(credited(1_533n, 0n));
        for (const { metadata, cumulativeAmount } of proofs) {
          expect(workerTailProblem(metadata, BigInt(cumulativeAmount), floor)).toBeNull();
          floor = decodeWorkerTail(metadata);
        }
        // A close capped below what the workers are credited carries no authorization the seller would refuse, and signs none.
        const sign = vi.spyOn(signer, 'signTypedData');
        expect(await manager.buildCloseChannelRequest(SELLER, { maxCumulative: 2_000n })).toEqual({ version: 1, channelId });
        expect(sign).not.toHaveBeenCalled();
      });

      it.each([['its own channel', true], ['a new channel', false]])('that counts more goes on from the usage it signs, on %s', async (_name, same) => {
        const { channelId, apply } = await withSigned1000();
        const id = same ? channelId : hexlify(randomBytes(32));
        await apply(id, newer);
        receiveOwed();
        await billOwed(id, '3533');
        expect(manager.getCumulativeAmount(SELLER)).toBe(3_533n);
        expect(signedUsage()).toEqual({ total: [61, 160, 3], services: [[61, 160, 3]] });
      });

      it.each([['confirmed', false], ['with a top-up still to confirm', true]])('that signs no reserve leaves the one of its channel as it is: %s', async (_name, toppedUp) => {
        const { channelId, apply } = await withSigned1000();
        if (toppedUp) {
          onChain.set(channelId, chainInfo(1, RESERVE));
          await manager.topUpReserve(SELLER, pmux);
          expect(manager.hasPendingReserveAuth(SELLER)).toBe(true);
        }
        const reserveOf = ({ reserveSalt, initialReserveAmount, reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount, createdAt, reservedAt }: StoredChannel) =>
          ({ reserveSalt, initialReserveAmount, reserveMaxAmount, latestReserveAuthSig, latestReserveDeadline, reserveAuthPending, confirmedReserveAmount, createdAt, reservedAt });
        const before = reserveOf(store.getChannel(channelId)!);
        expect(before).toMatchObject({ reserveSalt: expect.any(String), reserveAuthPending: toppedUp, confirmedReserveAmount: RESERVE.toString() });
        const ceiling = manager.getReserveCeiling(SELLER);
        await apply(channelId);
        expect(reserveOf(store.getChannel(channelId)!)).toEqual(before);
        expect(manager.getReserveCeiling(SELLER)).toBe(ceiling);
        expect(manager.hasPendingReserveAuth(SELLER)).toBe(toppedUp);
        store.close();
        setup();
        expect(manager.canReplayReserveAuth(SELLER)).toBe(true);
        expect(manager.hasPendingReserveAuth(SELLER)).toBe(toppedUp);
      });

      it.each([['as signed', (metadata: string) => metadata], ['in upper case', upper]])('keeps the usage counted on its channel, and the SpendingAuth beside a reserve signed at its amount, its metadata spelled %s', async (_name, spell) => {
        const { channelId, apply } = await withSigned1000();
        manager.recordAndPersistTokens(SELLER, 11, 100);
        store.upsertChannel({ ...store.getChannel(channelId)!, latestMetadata: credited(600n, 400n) });
        const before = store.getChannel(channelId)!;
        expect(upper(before.latestMetadata!)).not.toBe(before.latestMetadata);
        const proof = manager.latestSpendingAuth(SELLER);
        await apply(channelId, {
          metadata: spell(before.latestMetadata!), spendingAuthSig: '0x' + '55'.repeat(65), reserveSalt: before.reserveSalt!, reserveMaxAmount: before.reserveMaxAmount!, reserveDeadline: before.deadline,
        });
        expect(manager.getResponseTokenTotals(SELLER)).toEqual({ input: 11, output: 100, requests: 1 });
        expect(store.getChannel(channelId)).toMatchObject({
          tokensDelivered: '11', previousConsumption: '100', requestCount: 1, latestSpendingAuthSig: before.latestSpendingAuthSig,
        });
        expect(proof).not.toBeNull();
        expect(manager.latestSpendingAuth(SELLER)).toEqual(proof);
      });

      it.each(['the address lookup', 'a signature'])('never revives a channel settled and replaced while it waited for %s', async (at) => {
        const { channelId, apply, sent } = await withSigned1000();
        const { outcome } = await replayHeld(at, channelId, apply);
        manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, 1_000n);
        const replacement = await openChannel(pmux);
        expect(await outcome()).toBe(refused.code);
        expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.SETTLED);
        expect(manager.getActiveSession(SELLER)?.sessionId).toBe(replacement);
        expect(manager.getCumulativeAmount(SELLER)).toBe(0n);
        expect(sent.map((payload) => payload.channelId)).toEqual([replacement]);
      });

      it.each([CHANNEL_STATUS.SETTLED, CHANNEL_STATUS.TIMEOUT, CHANNEL_STATUS.GHOST])('never revives a channel stored as %s, however its ID is cased', async (status) => {
        const { channelId, apply, sent } = await withSigned1000();
        const stored = upper(hexlify(randomBytes(32)));
        const row = { ...store.getChannel(channelId)!, sessionId: stored, status, workerCreditDue: '{"verifiedCost":"0","cumulative":"1000","due":[],"refused":true}' };
        manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, 1_000n);
        store.upsertChannel(row);
        expect(manager.storedChannelId(SELLER, stored.toLowerCase())).toBe(stored);
        for (const id of [stored, stored.toLowerCase()]) await expect(apply(id)).rejects.toMatchObject(refused);
        expect(store.getChannel(stored)).toMatchObject({ status, workerCreditDue: row.workerCreditDue });
        expect(store.getChannel(stored.toLowerCase())).toBeNull();
        expect(manager.getActiveSession(SELLER)).toBeNull();
        expect(sent).toEqual([]);
      });

      it('stores no row of another buyer', async () => {
        const { channelId } = await withSigned1000();
        const sessionId = hexlify(randomBytes(32));
        const foreign = { ...store.getChannel(channelId)!, sessionId, buyerEvmAddr: '0x' + '66'.repeat(20) };
        await expect(manager.commitExternalAuthorization(foreign)).rejects.toMatchObject(refused);
        expect(store.getChannel(sessionId)).toBeNull();
      });

      it('stores no new channel whose worker credit exceeds the amount signed', async () => {
        const { apply, sent } = await withSigned1000();
        manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, 1_000n);
        const sessionId = hexlify(randomBytes(32));
        await expect(apply(sessionId, {
          cumulativeAmount: '1000',
          metadata: credited(1_001n, 0n),
          spendingAuthSig: '0x' + '33'.repeat(65),
        })).rejects.toMatchObject(refused);
        expect(store.getChannel(sessionId)).toBeNull();
        expect(manager.getActiveSession(SELLER)).toBeNull();
        expect(sent).toEqual([]);
      });
    });

    it('402 catch-up held at the on-chain read of the channel', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      onChain.set(oldChannelId, chainInfo(1, 7_000_000n));
      const read = gate();
      channels.getSession.mockImplementationOnce(async (channelId: string) => {
        read.arrive();
        await read.opened;
        return onChain.get(channelId);
      });
      const write = negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '60000' }), PEER, conn, REQUEST);

      const result = await replaceWhileHeld({ arrived: read.arrived, release: read.open }, write, oldChannelId, pmux);

      expect(await newChannelAfter(result)).toEqual(untouched());
      // The request joins the replacement instead of failing.
      await expect(write).resolves.toEqual({ action: 'retry', otherChannel: true });
    });

    it('402 held at the on-chain read while a parallel request retires the channel, before any replacement', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      onChain.set(oldChannelId, chainInfo(1, 7_000_000n));
      const read = gate();
      channels.getSession.mockImplementationOnce(async (channelId: string) => {
        read.arrive();
        await read.opened;
        return onChain.get(channelId);
      });
      const write = negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '60000' }), PEER, conn, REQUEST);

      await read.arrived;
      manager.retireSession(SELLER, CHANNEL_STATUS.SETTLED, OLD_SPENT);
      read.open();

      // It goes on to negotiate a channel itself (here stopped by the empty deposit), not fail on the retired one.
      await expect(write.then((r) => r.action)).resolves.toBe('return');
      expect(store.getChannel(oldChannelId)?.status).toBe(CHANNEL_STATUS.SETTLED);
      expect(manager.getActiveSession(SELLER)).toBeNull();
    });

    it('402 catch-up after reconciling the reserve with the chain', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      onChain.set(oldChannelId, chainInfo(1, RESERVE));
      const replacement = replaceAfterNext('reconcileReserveAmount');
      const write = negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '60000' }), PEER, conn, REQUEST);

      const result = await race(oldChannelId, write, replacement);

      expect(await newChannelAfter(result)).toEqual(untouched());
      // The request joins the replacement instead of failing.
      await expect(write).resolves.toEqual({ action: 'retry', otherChannel: true });
    });

    it('402 catch-up after replaying the pending reserve', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      await manager.topUpReserve(SELLER, pmux);
      onChain.set(oldChannelId, chainInfo(1, RESERVE));
      const replacement = replaceAfterNext('resendPendingReserveAuth');
      const write = negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '60000' }), PEER, conn, REQUEST);

      const result = await race(oldChannelId, write, replacement);

      expect(await newChannelAfter(result)).toEqual(untouched());
      // The request joins the replacement instead of failing.
      await expect(write).resolves.toEqual({ action: 'retry', otherChannel: true });
    });

    it('402 catch-up after the catch-up SpendingAuth', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      onChain.set(oldChannelId, chainInfo(1, RESERVE));
      const replacement = replaceAfterNext('extendCurrentSpendingAuth');
      const write = negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '60000' }), PEER, conn, REQUEST);

      const result = await race(oldChannelId, write, replacement);

      expect(await newChannelAfter(result)).toEqual(untouched());
      // The request joins the replacement instead of failing.
      await expect(write).resolves.toEqual({ action: 'retry', otherChannel: true });
    });

    /** What a budget-exhausted 402 left on the channel, after the seller's catch-up NeedAuth for more signed past it. */
    function afterCatchUp(channelId: string, outcome: string, sent: { mock: { calls: unknown[][] } }): Record<string, unknown> {
      return {
        outcome,
        status: store.getChannel(channelId)?.status,
        committed: store.getChannel(channelId)?.authMax,
        inMemory: manager.getCumulativeAmount(SELLER),
        sent: sent.mock.calls.map(([payload]) => (payload as SpendingAuthPayload).cumulativeAmount),
      };
    }

    const caughtUp = { outcome: 'retry', status: CHANNEL_STATUS.ACTIVE, committed: '38000', inMemory: 38_000n, sent: ['38000'] };

    function actionOf(write: Promise<{ action: string }>): Promise<string> {
      return write.then(({ action }) => action, (err: unknown) => String((err as { code?: unknown } | null)?.code ?? 'failed'));
    }

    it('402 catch-up held at the signer while the seller\'s catch-up NeedAuth signs higher', async () => {
      setupNegotiator();
      const channelId = await openChannel(pmux);
      await spend(channelId, 10_000n, pmux);
      onChain.set(channelId, chainInfo(1, RESERVE));
      const sent = vi.spyOn(pmux, 'sendSpendingAuth');
      const held = heldSignature();
      const write = actionOf(negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '20000' }), PEER, conn, REQUEST));
      await held.arrived;
      // Queued behind the catch-up on the seller lock: signs after it, higher.
      const higher = manager.handleNeedAuth(SELLER, needAuth(channelId, 28_000n), pmux);
      held.release();
      const [outcome] = await Promise.all([write, higher]);

      expect(afterCatchUp(channelId, outcome, sent)).toEqual({ ...caughtUp, sent: ['20000', '38000'] });
    });

    it('402 catch-up while the seller\'s higher catch-up NeedAuth is still being saved', async () => {
      setupNegotiator();
      const channelId = await openChannel(pmux);
      await spend(channelId, 10_000n, pmux);
      onChain.set(channelId, chainInfo(1, RESERVE));
      const sent = vi.spyOn(pmux, 'sendSpendingAuth');
      const saving = gate();
      const commit = store.commitAuthorization.bind(store);
      vi.spyOn(store, 'commitAuthorization').mockImplementation(async (channel, totals) => {
        commit(channel, totals);
        if (channel.authMax !== '38000') return;
        vi.mocked(store.commitAuthorization).mockImplementation(commit);
        saving.arrive();
        await saving.opened;
      });
      const higher = manager.handleNeedAuth(SELLER, needAuth(channelId, 28_000n), pmux);
      await saving.arrived;
      // The catch-up reaches the seller lock while the NeedAuth still holds it,
      // so it runs only after the higher one is saved. That one already signed
      // past the seller's target, so the catch-up signs nothing on top.
      const extend = manager.extendCurrentSpendingAuth.bind(manager);
      vi.spyOn(manager, 'extendCurrentSpendingAuth').mockImplementationOnce((...args) => {
        const run = extend(...args);
        saving.open();
        return run;
      });

      const [outcome] = await Promise.all([
        actionOf(negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '20000' }), PEER, conn, REQUEST)),
        higher,
      ]);

      expect(afterCatchUp(channelId, outcome, sent)).toEqual(caughtUp);
    });

    /** Replace the seller's channel, then handle a 402 the seller sent about the old one. */
    async function staleFor402(requirements: Partial<PaymentRequiredPayload>, via: 'body' | 'PaymentRequired'): Promise<Race> {
      const oldChannelId = await oldChannel(pmux);
      const newChannelId = replaceNow();
      onChain.set(newChannelId, chainInfo(1, RESERVE));
      const aboutOld = { minBudgetPerRequest: '10000', suggestedAmount: '1000000', ...requirements, channelId: oldChannelId };
      if (via === 'PaymentRequired') {
        await pmux.handleFrame({
          type: MessageType.PaymentRequired,
          messageId: 3,
          payload: codec.encodePaymentRequired({ ...aboutOld, requestId: REQUEST.requestId }),
        });
      }
      const result = await negotiator.handle402(make402(via === 'body' ? aboutOld : {}), PEER, conn, REQUEST);
      return { oldChannelId, newChannelId, outcome: result.action, sentAfterRetire: [] };
    }

    it.each([
      { about: 'says the old channel is exhausted', via: 'body', requirements: { requiredCumulativeAmount: '60000', reserveMaxAmount: OLD_SPENT.toString(), code: 'channel_exhausted' } },
      { about: 'asks the old channel to catch up', via: 'body', requirements: { requiredCumulativeAmount: '60000' } },
      { about: 'asks the old channel to catch up', via: 'PaymentRequired', requirements: { requiredCumulativeAmount: '60000' } },
    ] as const)('402 that $about, in its $via, handled after the new channel is committed', async ({ via, requirements }) => {
      setupNegotiator();

      const result = await staleFor402(requirements, via);

      expect(await newChannelAfter(result)).toEqual(untouched());
      expect(result.outcome).toBe('retry');
    });

    it('402 held at the on-chain check of stored sessions', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      const read = gate();
      channels.getSession
        .mockRejectedValueOnce(new Error('rpc down'))
        .mockImplementationOnce(async () => {
          read.arrive();
          await read.opened;
          return chainInfo(2, RESERVE, OLD_SPENT);
        });
      const write = negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '60000' }), PEER, conn, REQUEST);

      const result = await replaceWhileHeld({ arrived: read.arrived, release: read.open }, write, oldChannelId, pmux);

      expect(await newChannelAfter(result)).toEqual(untouched());
      expect(result.outcome).toBe('completed');
    });

    it('402 held at the reserved-balance check before ghosting a stale session', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      channels.getSession.mockRejectedValue(new Error('rpc down'));
      const balance = gate();
      deposits.getBuyerBalance
        .mockImplementationOnce(async () => {
          balance.arrive();
          await balance.opened;
          return { available: 0n, reserved: 0n, lastActivityAt: 0n };
        })
        .mockResolvedValue({ available: 0n, reserved: 0n, lastActivityAt: 0n });
      const write = negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '60000' }), PEER, conn, REQUEST);

      const result = await replaceWhileHeld({ arrived: balance.arrived, release: balance.open }, write, oldChannelId, pmux);

      expect(await newChannelAfter(result)).toEqual(untouched());
      expect(result.outcome).toBe('completed');
    });

    it('channel close held while draining a NeedAuth', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      const closeRequests = vi.spyOn(pmux, 'sendCloseChannelRequest');
      const held = heldSignature();
      void pmux.handleFrame({
        type: 0x58,
        messageId: 1,
        payload: enc.encode(JSON.stringify(needAuth(oldChannelId, 10_000n))),
      });
      const write = negotiator.requestChannelClose(SELLER, conn, { timeoutMs: 100 });

      const result = await replaceWhileHeld(held, write, oldChannelId, pmux);

      expect({
        ...await newChannelAfter(result),
        closeRequestedFor: closeRequests.mock.calls.map(([payload]) => payload.channelId === oldChannelId ? 'old' : 'new'),
      }).toEqual({ ...untouched(), closeRequestedFor: [] });
      expect(result.outcome).toBe('buyer-session-state');
    });

    it.each([{ includeAuth: true }, { includeAuth: false }, { maxCumulative: 40_000n }])('channel close queued behind another signature (%o)', async (options) => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      const closeRequests = vi.spyOn(pmux, 'sendCloseChannelRequest');
      const queued = vi.spyOn(manager, 'buildCloseChannelRequest');
      const held = heldSignature();
      const signing = settle(manager.resendCurrentSpendingAuth(SELLER, pmux));
      await held.arrived;
      const write = negotiator.requestChannelClose(SELLER, conn, { timeoutMs: 100, ...options });
      await vi.waitFor(() => expect(queued).toHaveBeenCalled());

      const result = await replaceWhileHeld(held, write, oldChannelId, pmux);
      await signing;

      expect({ ...await newChannelAfter(result), closeRequests: closeRequests.mock.calls.length }).toEqual({ ...untouched(), closeRequests: 0 });
      expect(result.outcome).toBe('buyer-session-state');
    });

    it('channel close answered closed after the channel was replaced', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      const closeRequests = vi.spyOn(pmux, 'sendCloseChannelRequest');
      const write = negotiator.requestChannelClose(SELLER, conn, { timeoutMs: 5_000 });
      const sent = gate();
      void vi.waitFor(() => expect(closeRequests).toHaveBeenCalled()).then(sent.arrive);

      const result = await replaceWhileHeld({
        arrived: sent.arrived,
        release: () => void pmux.handleFrame({
          type: 0x5A,
          messageId: 2,
          payload: enc.encode(JSON.stringify({ channelId: oldChannelId, status: 'closed', finalAmount: OLD_SPENT.toString(), txHash: '0x' + '12'.repeat(32) })),
        }),
      }, write, oldChannelId, pmux);

      expect(await newChannelAfter(result)).toEqual(untouched());
      expect(result.outcome).toBe('completed');
    });

    it.each([
      { endedAs: 'ghost', ending: [CHANNEL_STATUS.GHOST, undefined], recorded: '40000' },
      { endedAs: 'settled with an amount', ending: [CHANNEL_STATUS.SETTLED, OLD_SPENT], recorded: OLD_SPENT.toString() },
    ] as const)('channel close answered closed after the channel ended as $endedAs and was replaced', async ({ ending, recorded }) => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      const closeRequests = vi.spyOn(pmux, 'sendCloseChannelRequest');
      const write = negotiator.requestChannelClose(SELLER, conn, { timeoutMs: 5_000 });
      await vi.waitFor(() => expect(closeRequests).toHaveBeenCalled());
      manager.retireSession(SELLER, ...ending);
      const newChannelId = await openChannel(pmux);

      void pmux.handleFrame({
        type: MessageType.CloseChannelResult,
        messageId: 2,
        payload: enc.encode(JSON.stringify({ channelId: oldChannelId, status: 'closed', finalAmount: '40000', txHash: '0x' + '12'.repeat(32) })),
      });
      const outcome = await settle(write);

      const asked = store.getChannel(oldChannelId);
      expect({ status: asked?.status, settledAmount: asked?.settledAmount })
        .toEqual({ status: CHANNEL_STATUS.SETTLED, settledAmount: recorded });
      expect(await newChannelAfter({ oldChannelId, newChannelId, outcome, sentAfterRetire: [] })).toEqual(untouched());
      expect(outcome).toBe('completed');
    });

    it('channel close answered no_channel after the channel was replaced', async () => {
      setupNegotiator();
      const oldChannelId = await oldChannel(pmux);
      const closeRequests = vi.spyOn(pmux, 'sendCloseChannelRequest');
      const write = negotiator.requestChannelClose(SELLER, conn, { timeoutMs: 5_000 });
      const sent = gate();
      void vi.waitFor(() => expect(closeRequests).toHaveBeenCalled()).then(sent.arrive);

      const result = await replaceWhileHeld({
        arrived: sent.arrived,
        release: () => void pmux.handleFrame({
          type: 0x5A,
          messageId: 2,
          payload: enc.encode(JSON.stringify({ channelId: oldChannelId, status: 'rejected', code: 'no_channel', reason: 'unknown channel' })),
        }),
      }, write, oldChannelId, pmux);

      expect(await newChannelAfter(result)).toEqual(untouched());
      expect(result.outcome).toBe('completed');
    });

    it('per-request reserve top-up after the per-request SpendingAuth', async () => {
      setupNegotiator({ maxReserveAmountUsdc: 200_000n });
      const oldChannelId = await openChannel(pmux);
      await spend(oldChannelId, 100_000n, pmux);
      await spend(oldChannelId, 50_000n, pmux);
      onChain.set(oldChannelId, chainInfo(1, 200_000n));
      const locked = await negotiator.handle402(make402({ minBudgetPerRequest: '10000', requiredCumulativeAmount: '150000' }), PEER, conn, REQUEST);
      expect(locked.action).toBe('retry');
      negotiator.estimateCostFromResponse(PEER, {
        requestId: 'req-2',
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: enc.encode(JSON.stringify({ usage: { prompt_tokens: 0, completion_tokens: 100 } })),
      });
      const replacement = replaceAfterNext('signPerRequestAuth');
      const write = negotiator.sendPostResponseAuthTo(SELLER, conn);

      const result = await race(oldChannelId, write, replacement);

      expect(await newChannelAfter(result)).toEqual(untouched());
      expect(result.outcome).toBe('completed');
    });
  });
});
