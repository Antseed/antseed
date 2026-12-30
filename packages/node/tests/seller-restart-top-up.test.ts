/**
 * A seller killed or stopped around a top-up, then started again over the same
 * store, against a live buyer. Everything is real except the chain: the seller and
 * buyer managers, the negotiator, both request handlers, the channel stores
 * and the frames. The fake chain applies AntseedChannels' rules for the calls a
 * seller makes (amounts, the top-up threshold, signatures, deposit locks), each
 * call all or nothing, over in-memory channels.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, verifyTypedData, type AbstractSigner } from 'ethers';
import { computeChannelId, DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS } from '@antseed/protocol';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator, type NegotiationEmitter } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { ChannelsClient, type ChannelInfo } from '../src/payments/evm/channels-client.js';
import { makeChannelsDomain, RESERVE_AUTH_TYPES, SPENDING_AUTH_TYPES } from '../src/payments/evm/signatures.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { AntseedNode } from '../src/node.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { ConnectionState } from '../src/types/connection.js';

const CHAIN_ID = 31337;
const CHANNELS_ADDRESS = '0x' + 'cc'.repeat(20);
const OPENING_RESERVE = 250_000n;
const MIN_BUDGET = 10_000n;
/** Lifetime of the buyer's top-up authorizations: expired within a downtime too short for an idle settle. */
const AUTH_DURATION_SECS = 300;
const ACTIVE = 1;
const CLOSED = 2;
/** How long a topUp() or close() takes to be mined. */
const MINING_MS = 2_000;
/** One way between buyer and seller. */
const LATENCY_MS = 20;
/** One chain read. */
const READ_MS = 50;
/** Real time a test may take: its fake clock runs fast, but a loaded machine runs it slowly. */
const TEST_TIMEOUT_MS = 60_000;
const DOMAIN = makeChannelsDomain(CHAIN_ID, CHANNELS_ADDRESS);

/** What a topUp() does while the seller is about to be killed. */
type TopUpFate = 'lands' | 'mined-unseen' | 'never-sent';

/** AntseedChannels' rules for the calls a seller makes, over in-memory channels. */
class FakeChain {
  readonly channels = new Map<string, ChannelInfo>();
  topUpFate: TopUpFate = 'lands';
  /** The buyer's deposits, locked and not. */
  funds = 100_000_000n;

  read(channelId: string): ChannelInfo {
    const channel = this.channels.get(channelId);
    if (!channel) throw new Error(`no channel ${channelId}`);
    return channel;
  }

  /** What `channels(id)` returns: a zero struct for a channel that does not exist. */
  session(channelId: string): ChannelInfo {
    return { ...(this.channels.get(channelId) ?? {
      buyer: '0x' + '00'.repeat(20), seller: '0x' + '00'.repeat(20), deposit: 0n, settled: 0n,
      metadataHash: '0x' + '00'.repeat(32), deadline: 0n, settledAt: 0n, closeRequestedAt: 0n, status: 0,
    }) };
  }

  /** The buyer's deposits not locked in an active channel nor paid out of a closed one. */
  available(): bigint {
    let used = 0n;
    for (const channel of this.channels.values()) used += channel.status === ACTIVE ? channel.deposit : channel.settled;
    return this.funds - used;
  }

  private _lock(amount: bigint): void {
    if (this.available() < amount) throw new Error('execution reverted: InsufficientBalance');
  }

  reserved(): bigint {
    let total = 0n;
    for (const channel of this.channels.values()) {
      if (channel.status === ACTIVE) total += channel.deposit - channel.settled;
    }
    return total;
  }

  private _active(channelId: string): ChannelInfo {
    const channel = this.read(channelId);
    if (channel.status !== ACTIVE) throw new Error('execution reverted: ChannelNotActive');
    return channel;
  }

  /** Checks a SpendingAuth the way `_settleSpend` does, without writing anything. */
  private _verifySpending(channel: ChannelInfo, channelId: string, amount: bigint, metadata: string, sig: string): void {
    const signer = verifyTypedData(DOMAIN, SPENDING_AUTH_TYPES, { channelId, cumulativeAmount: amount, metadataHash: keccak256(metadata) }, sig);
    if (signer.toLowerCase() !== channel.buyer.toLowerCase()) throw new Error('execution reverted: InvalidSignature');
  }

  async reserve(signer: AbstractSigner, buyer: string, salt: string, maxAmount: bigint, deadline: bigint, sig: string): Promise<string> {
    const seller = await signer.getAddress();
    const channelId = computeChannelId(buyer, seller, salt);
    if (this.channels.has(channelId)) throw new Error('execution reverted: ChannelExists');
    const reserveSigner = verifyTypedData(DOMAIN, RESERVE_AUTH_TYPES, { channelId, maxAmount, deadline }, sig);
    if (reserveSigner.toLowerCase() !== buyer.toLowerCase()) throw new Error('execution reverted: InvalidSignature');
    this._lock(maxAmount);
    this.channels.set(channelId, {
      buyer, seller, deposit: maxAmount, settled: 0n, metadataHash: '0x' + '00'.repeat(32),
      deadline, settledAt: 0n, closeRequestedAt: 0n, status: ACTIVE,
    });
    return '0xreserve';
  }

  async topUp(channelId: string, amount: bigint, metadata: string, sig: string, newMax: bigint, deadline: bigint, reserveSig: string): Promise<string> {
    const fate = this.topUpFate;
    if (fate === 'never-sent') return new Promise(() => {});
    if (fate === 'lands') await new Promise((resolve) => setTimeout(resolve, MINING_MS));
    const channel = this._active(channelId);
    if (BigInt(Math.floor(Date.now() / 1000)) > deadline) throw new Error('execution reverted: ChannelExpired');
    if (newMax <= channel.deposit) throw new Error('execution reverted: TopUpAmountTooLow');
    let settled = channel.settled;
    if (amount > settled) {
      if (amount > channel.deposit) throw new Error('execution reverted: InvalidAmount');
      this._verifySpending(channel, channelId, amount, metadata, sig);
      settled = amount;
    }
    if (settled < (channel.deposit * DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS) / 10_000n) throw new Error('execution reverted: TopUpThresholdNotMet');
    const reserveSigner = verifyTypedData(DOMAIN, RESERVE_AUTH_TYPES, { channelId, maxAmount: newMax, deadline }, reserveSig);
    if (reserveSigner.toLowerCase() !== channel.buyer.toLowerCase()) throw new Error('execution reverted: InvalidSignature');
    this._lock(newMax - channel.deposit);
    channel.settled = settled;
    channel.deposit = newMax;
    channel.deadline = deadline;
    return fate === 'mined-unseen' ? new Promise(() => {}) : '0xtopup';
  }

  async close(channelId: string, finalAmount: bigint, metadata: string, sig: string): Promise<string> {
    await new Promise((resolve) => setTimeout(resolve, MINING_MS));
    const channel = this._active(channelId);
    if (finalAmount < channel.settled) throw new Error('execution reverted: FinalAmountBelowSettled');
    if (finalAmount > channel.deposit) throw new Error('execution reverted: InvalidAmount');
    if (finalAmount > channel.settled) this._verifySpending(channel, channelId, finalAmount, metadata, sig);
    channel.settled = finalAmount;
    channel.status = CLOSED;
    return '0xclose';
  }
}

/** A paid model whose answers report no usage, so requests served after the restart add no spend. */
function createProvider(): Provider {
  return {
    name: 'openai',
    services: ['test-model'],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    maxConcurrency: 64,
    async handleRequest(request) {
      return {
        requestId: request.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 0, completion_tokens: 0 } })),
      };
    },
    getCapacity: () => ({ current: 0, max: 64 }),
  };
}

/** Real turns of the event loop: hashing and frame handling are not all microtasks. */
async function drain(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Advance fake time until `work` settles, so waits and retries inside it run. */
async function finish<T>(work: Promise<T>, maxMs = 180_000): Promise<T> {
  let settled = false;
  const tracked = work.finally(() => { settled = true; });
  for (let waited = 0; !settled && waited < maxMs; waited += 100) {
    await drain();
    await vi.advanceTimersByTimeAsync(100);
  }
  if (!settled) throw new Error(`still running after ${maxMs} ms`);
  return tracked;
}

/** Let the frames in flight arrive and be answered. */
async function flush(): Promise<void> {
  for (let step = 0; step < 10; step += 1) {
    await drain();
    await vi.advanceTimersByTimeAsync(LATENCY_MS);
  }
}

/** Delivers a frame after the network's latency; frames sent in order arrive in order. */
function overTheNetwork(deliver: () => Promise<unknown>): void {
  setTimeout(() => { void deliver(); }, LATENCY_MS);
}

describe('a seller restarted around a top-up', () => {
  const sellerIdentity = identityFromPrivateKeyHex(randomBytes(32).toString('hex'));
  const buyerIdentity = identityFromPrivateKeyHex(randomBytes(32).toString('hex'));
  const sellerPeer = sellerIdentity.peerId;
  const buyerPeer = buyerIdentity.peerId;
  const peer = { peerId: sellerPeer };
  let dirs: string[];
  let chain: FakeChain;
  let buyerStore: ChannelStore;
  let buyer: BuyerPaymentManager;
  let negotiator: BuyerPaymentNegotiator;
  let requestHandler: BuyerRequestHandler;
  let seller: ReturnType<typeof startSeller>;
  let buyerConn: ReturnType<typeof connectBuyer>;
  let buyerChannels: ChannelsClient;
  /** Chain clients of killed seller processes. */
  let killed: Set<ChannelsClient>;
  let requests = 0;

  function dir(name: string): string {
    const path = mkdtempSync(join(tmpdir(), name));
    dirs.push(path);
    return path;
  }

  /** One seller process: its store, payment manager and request handler, on a new connection. */
  function startSeller(dataDir: string) {
    const store = new ChannelStore(dataDir);
    const payments = new SellerPaymentManager(sellerIdentity, {
      rpcUrl: 'http://127.0.0.1:1',
      channelsContractAddress: CHANNELS_ADDRESS,
      chainId: CHAIN_ID,
      dataDir,
      minBudgetPerRequest: MIN_BUDGET.toString(),
    }, store, () => (process.alive && buyerConn.state === ConnectionState.Open ? process.paymentMux : undefined));
    const handler = new SellerRequestHandler({
      identity: sellerIdentity,
      providers: [createProvider()],
      sellerPaymentManager: payments,
      channelsClient: {} as never,
      sessionTracker: null,
      announcer: null,
      emit: () => false,
    });
    const process = {
      dataDir, store, payments, handler, alive: true,
      /** Later top-ups of the buyer never reach this process. */
      missesTopUps: false,
      paymentMux: undefined as unknown as PaymentMux,
      proxy: undefined as unknown as ReturnType<SellerRequestHandler['handleConnection']>['mux'],
    };
    const conn = {
      send(frame: Uint8Array) {
        overTheNetwork(async () => {
          if (!process.alive) return;
          const { message } = decodeFrame(frame)!;
          if (PaymentMux.isPaymentMessage(message.type)) {
            await negotiator.getOrCreatePaymentMux(sellerPeer, buyerConn).handleFrame(message);
          } else {
            await buyerConn.proxy.handleFrame(message);
          }
        });
      },
      hasRemoteCapability: () => false,
      remoteAddress: '203.0.113.7',
    };
    process.paymentMux = new PaymentMux(conn as never);
    process.paymentMux.onSpendingAuth((payload) => {
      if (process.missesTopUps && payload.reserveMaxAmount) return;
      void payments.handleSpendingAuth(buyerPeer, payload, process.paymentMux);
    });
    process.paymentMux.onCloseChannelRequest((payload) => {
      void payments.handleCloseChannelRequest(buyerPeer, payload, process.paymentMux)
        .then((result) => { if (process.alive) process.paymentMux.sendCloseChannelResult(result); });
    });
    process.proxy = handler.handleConnection(conn as never, buyerPeer, process.paymentMux, undefined as never).mux;
    return process;
  }

  /** The buyer's end of a new connection to the seller process running now. */
  function connectBuyer() {
    const conn = {
      state: ConnectionState.Open,
      proxy: undefined as unknown as ProxyMux,
      send(frame: Uint8Array) {
        const target = seller;
        overTheNetwork(async () => {
          if (!target.alive) return;
          const { message } = decodeFrame(frame)!;
          await (PaymentMux.isPaymentMessage(message.type) ? target.paymentMux : target.proxy).handleFrame(message);
        });
      },
      on: () => undefined,
      off: () => undefined,
    };
    conn.proxy = new ProxyMux(conn as never);
    return conn;
  }

  /** SIGKILL: nothing the process held in memory survives, only its store; its chain calls never finish. Then start again. */
  async function restartSeller(): Promise<void> {
    seller.alive = false;
    killed.add(seller.payments.channelsClient);
    seller.store.close();
    negotiator.onPeerDisconnect(sellerPeer);
    chain.topUpFate = 'lands';
    seller = startSeller(seller.dataDir);
    buyerConn = connectBuyer();
    await finish(seller.payments.validateHydratedChannels());
    await finish(seller.payments.checkTimeouts());
  }

  /** The node's own stop() over this seller process: returns how long it took and what the buyer had signed by its end. */
  async function stopSeller(channelId: string): Promise<{ tookMs: number; signed: bigint }> {
    const conn = { get state() { return buyerConn.state; }, drainOutgoing: async () => true };
    const node = new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: 60_000 });
    Object.assign(node, {
      _started: true, _sellerHandler: seller.handler, _sellerPaymentManager: seller.payments, _channelStore: seller.store,
      _connectionManager: {
        connections: new Map([[buyerPeer, conn]]), getConnection: () => conn,
        closeAll: () => { buyerConn.state = ConnectionState.Closed; negotiator.onPeerDisconnect(sellerPeer); },
      },
    });
    const startedAt = Date.now();
    await finish(node.stop());
    const tookMs = Date.now() - startedAt;
    const stored = new ChannelStore(seller.dataDir);
    try {
      return { tookMs, signed: BigInt(stored.getChannel(channelId)!.authMax) };
    } finally {
      stored.close();
    }
  }

  /** The connection drops between two requests; the seller keeps running. */
  function dropConnection(): void {
    buyerConn.state = ConnectionState.Closed;
    negotiator.onPeerDisconnect(sellerPeer);
    seller.payments.onBuyerDisconnect(buyerPeer);
  }

  async function openChannel(): Promise<string> {
    const channelId = await finish(buyer.authorizeSpending(sellerPeer, negotiator.getOrCreatePaymentMux(sellerPeer, buyerConn), MIN_BUDGET, OPENING_RESERVE));
    await flush();
    expect(buyer.isAuthorized(sellerPeer)).toBe(true);
    return channelId;
  }

  /** One request served and signed for, as under load: the seller records it, the buyer answers its NeedAuth. */
  async function serve(channelId: string, cost: bigint): Promise<void> {
    const requestId = `served-${requests += 1}`;
    seller.payments.recordSpend(channelId, cost);
    buyer.recordDeliveredResponse(sellerPeer, requestId, { costUsdc: cost });
    await finish(buyer.handleNeedAuth(sellerPeer, {
      channelId,
      requiredCumulativeAmount: seller.payments.getCumulativeSpend(channelId).toString(),
      currentAcceptedCumulative: seller.payments.getAcceptedCumulative(channelId).toString(),
      deposit: '0',
      requestId,
      lastRequestCost: cost.toString(),
      inputTokens: '0',
      outputTokens: '0',
    }, negotiator.getOrCreatePaymentMux(sellerPeer, buyerConn)));
    await flush();
  }

  /** One client request through the buyer's real request handling; returns the status the client got. */
  async function send(): Promise<number> {
    const response = await requestHandler.sendRequest(peer, {
      requestId: `after-restart-${requests += 1}`, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'test-model', messages: [] })),
    });
    // The only failure a client may see is one that tells it to retry.
    if (response.statusCode !== 200) expect([response.statusCode, response.headers['retry-after']]).toEqual([503, '2']);
    return response.statusCode;
  }

  /** `count` clients, each starting `staggerMs` after the one before and retrying a retryable answer until it is served. */
  async function serveClients(count: number, staggerMs = 0): Promise<void> {
    await finish(Promise.all(Array.from({ length: count }, async (_, index) => {
      if (index > 0 && staggerMs > 0) await new Promise((resolve) => setTimeout(resolve, index * staggerMs));
      while (await send() !== 200) await new Promise((resolve) => setTimeout(resolve, 2_000));
    })));
  }

  /** The channel must have gone on, and settle what the buyer signed once it is closed. */
  async function expectPaidOnSameChannel(channelId: string, signed: bigint): Promise<void> {
    const goesOn = chain.read(channelId).status === ACTIVE && chain.channels.size === 1;
    if (goesOn) await finish(seller.payments.settleSession(buyerPeer));
    expect({ settled: chain.read(channelId).settled, goesOn }).toEqual({ settled: signed, goesOn: true });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    dirs = [];
    chain = new FakeChain();
    const client = ChannelsClient.prototype;
    // `readAddress` reads through it too.
    vi.spyOn(client, 'resolveReadAddress').mockImplementation(() => Promise.resolve({ address: CHANNELS_ADDRESS, resolved: true }));
    killed = new Set();
    /** A chain call from a live process; a killed one's never finishes. */
    function call<T>(from: ChannelsClient, run: () => Promise<T>): Promise<T> {
      return killed.has(from) ? new Promise(() => {}) : run();
    }
    const rpc = <T>(read: () => T): Promise<T> => new Promise((resolve, reject) => {
      setTimeout(() => { try { resolve(read()); } catch (err) { reject(err); } }, READ_MS);
    });
    vi.spyOn(client, 'getSession').mockImplementation(function (this: ChannelsClient, id: string) {
      return call(this, () => rpc(() => chain.session(id)));
    });
    vi.spyOn(client, 'getTopUpSettledThresholdBps').mockImplementation(function (this: ChannelsClient) {
      return call(this, () => rpc(() => DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS));
    });
    vi.spyOn(client, 'reserve').mockImplementation(function (this: ChannelsClient, signer, buyerAddr, salt, max, deadline, sig) {
      return call(this, () => chain.reserve(signer, buyerAddr, salt, max, deadline, sig));
    });
    vi.spyOn(client, 'topUp').mockImplementation(function (this: ChannelsClient, _signer, id, amount, metadata, sig, max, deadline, reserveSig) {
      return call(this, () => chain.topUp(id, amount, metadata, sig, max, deadline, reserveSig));
    });
    vi.spyOn(client, 'close').mockImplementation(function (this: ChannelsClient, _signer, id, amount, metadata, sig) {
      return call(this, () => chain.close(id, amount, metadata, sig));
    });

    const buyerDir = dir('restart-buyer-');
    buyerStore = new ChannelStore(buyerDir);
    buyer = new BuyerPaymentManager(buyerIdentity, {
      rpcUrl: 'http://127.0.0.1:1',
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      channelsContractAddress: CHANNELS_ADDRESS,
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      chainId: CHAIN_ID,
      defaultAuthDurationSecs: AUTH_DURATION_SECS,
      maxPerRequestUsdc: 150_000n,
      maxReserveAmountUsdc: OPENING_RESERVE,
      dataDir: buyerDir,
    }, buyerStore);
    buyer.setSigner(buyerIdentity.wallet);
    const balance = async () => ({ available: chain.available(), reserved: chain.reserved(), lastActivityAt: 0n });
    vi.spyOn(buyer.depositsClient, 'getBuyerBalance').mockImplementation(balance);
    buyerChannels = new ChannelsClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: CHANNELS_ADDRESS, evmChainId: CHAIN_ID });
    const emitter: NegotiationEmitter = { emit: () => false };
    negotiator = new BuyerPaymentNegotiator(buyerIdentity, buyer, buyer.depositsClient, buyerChannels, buyerStore, {}, emitter);
    requestHandler = new BuyerRequestHandler({}, {
      localPeerId: buyerPeer,
      negotiator,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => buyerConn as never,
      getMux: () => buyerConn.proxy,
      getVerificationMux: () => ({}) as never,
      registerPaymentMux: () => undefined,
    });

    seller = startSeller(dir('restart-seller-'));
    buyerConn = connectBuyer();
  });

  afterEach(() => {
    seller.alive = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
    seller.store.close();
    buyerStore.close();
    for (const path of dirs) rmSync(path, { recursive: true, force: true });
  });

  /**
   * Serve until the first top-up is mined without the seller hearing of it, and
   * more is signed than its deposit. The seller stores the buyer's next top-up
   * too, unless `onlyMined`.
   */
  async function servePastUnseenTopUp(onlyMined = false): Promise<{ channelId: string; signed: bigint }> {
    const channelId = await openChannel();
    chain.topUpFate = 'mined-unseen';
    while (seller.payments.getCumulativeSpend(channelId) < 1_250_000n) {
      await serve(channelId, 23_201n);
      seller.missesTopUps = onlyMined && chain.read(channelId).deposit > OPENING_RESERVE;
    }
    const signed = buyer.getCumulativeAmount(sellerPeer);
    const { deposit } = chain.read(channelId);
    expect(signed).toBeGreaterThan(deposit);
    // Too little is accepted for the next top-up to pass the threshold.
    expect(seller.payments.getAcceptedCumulative(channelId) * 10_000n).toBeLessThan(deposit * DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS);
    const stored = BigInt(seller.store.getChannel(channelId)?.reserveMaxAmount ?? '0');
    expect(stored > deposit ? 'next' : stored === deposit ? 'mined' : 'none').toBe(onlyMined ? 'mined' : 'next');
    return { channelId, signed };
  }

  it.each([
    ['the next one is stored', false],
    ['only the mined one is stored', true],
  ])('collects what the buyer signed when killed right after its top-up is mined and %s', async (_, onlyMined) => {
    const { channelId, signed } = await servePastUnseenTopUp(onlyMined);

    await restartSeller();
    await serveClients(16);

    await expectPaidOnSameChannel(channelId, signed);
  }, TEST_TIMEOUT_MS);

  it('collects what the buyer signed when two clients keep missing each other', async () => {
    const { channelId, signed } = await servePastUnseenTopUp();

    await restartSeller();
    await serveClients(2, 8_100);

    await expectPaidOnSameChannel(channelId, signed);
  }, TEST_TIMEOUT_MS);

  /** The buyer's chain read fails while it handles the first ask, so it neither sends its top-up again nor closes. */
  async function askInVain(): Promise<void> {
    vi.spyOn(buyerChannels, 'getSession').mockRejectedValueOnce(new Error('rpc timeout'));
    await finish(send());
  }

  it('asks again when the buyer could not act on the first ask', async () => {
    const { channelId, signed } = await servePastUnseenTopUp();

    await restartSeller();
    await askInVain();
    await serveClients(1);

    await expectPaidOnSameChannel(channelId, signed);
  }, TEST_TIMEOUT_MS);

  it('collects what the buyer signed when the connection drops after the ask and comes back', async () => {
    const { channelId, signed } = await servePastUnseenTopUp();

    await restartSeller();
    await askInVain();
    dropConnection();
    await vi.advanceTimersByTimeAsync(10_000);
    await finish(seller.payments.checkTimeouts());
    buyerConn = connectBuyer();
    await serveClients(1);
    // The end of the window does not close it either: the buyer is back.
    await vi.advanceTimersByTimeAsync(60_000);

    await expectPaidOnSameChannel(channelId, signed);
  }, TEST_TIMEOUT_MS);

  it.each([
    ['at once when the buyer was not asked yet', false, MINING_MS],
    ['when the window ends after the ask', true, 60_000 + MINING_MS],
  ])('closes the channel of a buyer that disconnects for good %s', async (_, asked, closedWithinMs) => {
    const { channelId } = await servePastUnseenTopUp();

    await restartSeller();
    if (asked) await askInVain();
    const accepted = seller.payments.getAcceptedCumulative(channelId);
    dropConnection();
    await vi.advanceTimersByTimeAsync(closedWithinMs);

    expect(chain.read(channelId)).toMatchObject({ status: CLOSED, settled: accepted });
  }, TEST_TIMEOUT_MS);

  it('collects what the buyer signed when the seller restarts twice before the buyer retries', async () => {
    const { channelId, signed } = await servePastUnseenTopUp(true);

    await restartSeller();
    expect(seller.store.getChannel(channelId)?.latestReserveAuthSig).toBeNull();
    // The second start cannot read the channel at first.
    vi.mocked(ChannelsClient.prototype.getSession).mockRejectedValueOnce(new Error('rpc timeout'));
    await restartSeller();
    await serveClients(16);

    await expectPaidOnSameChannel(channelId, signed);
  }, TEST_TIMEOUT_MS);

  it('collects what the buyer signed when the top-up it stored expired while it was down', async () => {
    const channelId = await openChannel();
    chain.topUpFate = 'never-sent';
    while (seller.payments.getCumulativeSpend(channelId) < 499_000n) await serve(channelId, 23_201n);
    const signed = buyer.getCumulativeAmount(sellerPeer);
    expect(signed).toBeGreaterThan(chain.read(channelId).deposit);
    expect(seller.store.getChannel(channelId)?.latestReserveAuthSig).toBeTruthy();

    seller.alive = false;
    await vi.advanceTimersByTimeAsync((AUTH_DURATION_SECS + 60) * 1_000);
    await restartSeller();
    expect(seller.store.getChannel(channelId)?.latestReserveAuthSig).toBeNull();
    await serveClients(16);

    await expectPaidOnSameChannel(channelId, signed);
  }, TEST_TIMEOUT_MS);

  it('has the work past the deposit signed for when stopped while the top-up is being mined', async () => {
    const channelId = await openChannel();
    while (!seller.payments.isTopUpRunning(channelId)) await serve(channelId, 23_201n);
    const spent = OPENING_RESERVE + 40_000n;
    const last = spent - seller.payments.getCumulativeSpend(channelId);
    seller.payments.recordSpend(channelId, last);
    buyer.recordDeliveredResponse(sellerPeer, 'last', { costUsdc: last });
    const asked = vi.spyOn(seller.paymentMux, 'sendNeedAuth');

    expect((await stopSeller(channelId)).signed).toBe(spent);
    // The buyer is told the raised deposit, not the one before the top-up.
    expect(asked).toHaveBeenCalledOnce();
    expect(asked.mock.calls[0]![0].deposit).toBe(chain.read(channelId).deposit.toString());
    await restartSeller();
    await serveClients(2);

    await expectPaidOnSameChannel(channelId, spent);
  }, TEST_TIMEOUT_MS);

  it('collects what the buyer signed when stopped, not killed, before it hears that its top-up was mined', async () => {
    const { channelId, signed } = await servePastUnseenTopUp();

    const stop = await stopSeller(channelId);
    // Nothing can be signed for in time: the stop does not wait longer than its 5 seconds, and the restart collects.
    expect(stop.signed).toBeLessThan(signed);
    expect(stop.tookMs).toBeLessThan(6_000);
    await restartSeller();
    await serveClients(16);

    await expectPaidOnSameChannel(channelId, signed);
  }, TEST_TIMEOUT_MS);

  it('collects what the buyer signed when stopped again right after the ask of a restart', async () => {
    const { channelId, signed } = await servePastUnseenTopUp();

    await restartSeller();
    const asked = vi.spyOn(seller.paymentMux, 'sendPaymentRequired');
    const client = send();
    while (asked.mock.calls.length === 0) {
      await drain();
      await vi.advanceTimersByTimeAsync(LATENCY_MS);
    }
    expect((await stopSeller(channelId)).signed).toBe(signed);
    await finish(client);
    await restartSeller();
    await serveClients(4);

    await expectPaidOnSameChannel(channelId, signed);
  }, TEST_TIMEOUT_MS);
});
