import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id, keccak256 } from 'ethers';
import { VIDEO_DOWNLOAD_STREAM_HEADER, VIDEO_DOWNLOAD_STREAM_VERSION } from '@antseed/protocol/http';
import { AntseedNode } from '../src/node.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { CHAIN_CONFIGS } from '../src/payments/chain-config.js';
import { SellerFreeUsageManager } from '../src/payments/seller-free-usage-manager.js';
import { BuyerFreeUsageManager } from '../src/payments/buyer-free-usage-manager.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE } from '../src/payments/channel-store.js';
import { DepositsClient } from '../src/payments/evm/deposits-client.js';
import { ResourceOwnershipStore } from '../src/resources/resource-ownership-store.js';
import { SellerSessionTracker } from '../src/metering/seller-session-tracker.js';
import { MeteringStorage } from '../src/metering/storage.js';
import { PeerConnection } from '../src/p2p/connection-manager.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { VerificationMux } from '../src/verification/verification-mux.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import { decodeFreeUsageAuth, decodeFreeUsageOpen, decodeNeedFreeUsageAuth } from '../src/p2p/payment-codec.js';
import { encodeHttpRequest, decodeHttpResponse } from '../src/proxy/request-codec.js';
import { identityFromPrivateKeyHex, type Identity } from '../src/p2p/identity.js';
import { ConnectionState } from '../src/types/connection.js';
import { MessageType } from '../src/types/protocol.js';
import type { PeerId, PeerInfo } from '../src/types/peer.js';
import type { Provider, ProviderStreamCallbacks } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import {
  computeChannelId,
  computeMetadataHash,
  encodeMetadata,
  makeChannelsDomain,
  RESERVE_AUTH_TYPES,
  SPENDING_AUTH_TYPES,
  signSpendingAuth,
  ZERO_METADATA,
} from '../src/payments/evm/signatures.js';
import { connectionPair, wireFrames } from './helpers/framed-connection.js';
import { fakeChannelChain } from './helpers/fake-channel-chain.js';
import { fakeSocket } from './helpers/fake-socket.js';
import { stubWalletRpc } from './helpers/stub-wallet-rpc.js';

// The local chain's deployed AntseedChannels: no seller facade, so the seller needs no probe.
const { evmChainId: CHAIN_ID, channelsContractAddress: CHANNELS_ADDR } = CHAIN_CONFIGS['base-local'];
const DEPOSITS_ADDR = '0x' + 'dd'.repeat(20);
const USDC_ADDR = '0x' + 'ee'.repeat(20);
const FREE_USAGE_ADDR = '0x0165878A594ca255338adfa4d48449f69242Eb8F';
const FIRST_SIGN_CAP = 1_000_000n;

function makeId(hexByte?: string): Identity {
  return identityFromPrivateKeyHex(hexByte ? hexByte.repeat(32) : randomBytes(32).toString('hex'));
}

function mp4Video(durationMs: number): Uint8Array {
  const box = (type: string, body: Buffer): Buffer => {
    const out = Buffer.alloc(8 + body.length);
    out.writeUInt32BE(out.length, 0);
    out.write(type, 4, 'ascii');
    body.copy(out, 8);
    return out;
  };
  const mvhd = Buffer.alloc(24);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(durationMs, 16);
  return new Uint8Array(Buffer.concat([
    box('ftyp', Buffer.from('isom\x00\x00\x02\x00isom', 'binary')),
    box('moov', box('mvhd', mvhd)),
  ]));
}

async function signReserve(buyer: Identity, channelId: string, maxAmount: bigint, deadline: number): Promise<string> {
  return buyer.wallet.signTypedData(makeChannelsDomain(CHAIN_ID, CHANNELS_ADDR), RESERVE_AUTH_TYPES, {
    channelId,
    maxAmount,
    deadline: BigInt(deadline),
  });
}

describe('seller graceful shutdown regressions', () => {
  let tmpDir: string;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'antseed-shutdown-reg-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0)) {
      try { fn(); } catch { /* ignore */ }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function setupVideo(priceUsd: number) {
    const buyer = makeId();
    const seller = makeId();
    const buyerStore = new ChannelStore(join(tmpDir, 'buyer'));
    const sellerStore = new ChannelStore(join(tmpDir, 'seller'));
    const ownership = new ResourceOwnershipStore(join(tmpDir, 'own.db'));
    const metering = new MeteringStorage(':memory:');
    const sessionTracker = new SellerSessionTracker(
      seller,
      metering,
      null,
      {},
      { onSessionFinalized: () => {}, onSessionUpdated: () => {} },
    );
    cleanups.push(() => {
      sessionTracker.clearTimers();
      metering.close();
      buyerStore.close();
      sellerStore.close();
      ownership.close();
    });

    vi.spyOn(DepositsClient.prototype, 'getBuyerBalance').mockResolvedValue({
      available: 20_000_000n,
      reserved: 0n,
      lastActivityAt: 0n,
    });

    const common = { rpcUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, channelsContractAddress: CHANNELS_ADDR };
    const bpm = new BuyerPaymentManager(buyer, {
      ...common,
      depositsContractAddress: DEPOSITS_ADDR,
      usdcAddress: USDC_ADDR,
      identityRegistryAddress: '0x' + '11'.repeat(20),
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: 5_000_000n,
      maxReserveAmountUsdc: 10_000_000n,
      maxVideoRequestUsdc: 10_000_000n,
      dataDir: join(tmpDir, 'buyer'),
    }, buyerStore);
    bpm.setSigner(buyer.wallet);

    const spm = new SellerPaymentManager(seller, {
      ...common,
      dataDir: join(tmpDir, 'seller'),
      minBudgetPerRequest: '10000',
    }, sellerStore);
    const fake = fakeChannelChain(spm.channelsClient, {
      buyerAddress: buyer.wallet.address,
      sellerAddress: seller.wallet.address,
      firstSignCap: FIRST_SIGN_CAP,
    });

    const videoBytes = mp4Video(5_000);
    const videoUnitModel = { version: 1 as const, components: [{ unit: 'video_generations' as const, priceUsd }] };
    const provider: Provider = {
      name: 'venice',
      services: ['video-model'],
      serviceApiProtocols: { 'video-model': ['venice-video'] },
      serviceUnitBillingModels: { 'video-model': { 'venice-video': videoUnitModel } },
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      maxConcurrency: 4,
      getCapacity: () => ({ current: 0, max: 4 }),
      handleRequest: vi.fn(async (req: SerializedHttpRequest) => ({
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ queue_id: 'job-1', status: 'PROCESSING' })),
      })),
      handleRequestStream: vi.fn(async (req: SerializedHttpRequest, cb: ProviderStreamCallbacks) => {
        if (!req.path.endsWith('/video/retrieve')) return provider.handleRequest(req);
        cb.onResponseStart({
          requestId: req.requestId,
          statusCode: 200,
          headers: {
            'content-type': 'video/mp4',
            'x-antseed-streaming': '1',
            [VIDEO_DOWNLOAD_STREAM_HEADER]: VIDEO_DOWNLOAD_STREAM_VERSION,
          },
          body: new Uint8Array(0),
        });
        await cb.onResponseChunk({ requestId: req.requestId, data: videoBytes, done: false });
        await cb.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return { requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'video/mp4' }, body: new Uint8Array(0) };
      }),
    };

    const sellerHandler = new SellerRequestHandler({
      identity: seller,
      providers: [provider],
      sellerPaymentManager: spm,
      channelsClient: spm.channelsClient,
      sessionTracker,
      announcer: null,
      resourceOwnershipStore: ownership,
      emit: () => false,
    });

    const { buyerSide, sellerSide } = connectionPair();
    const sellerSocket = fakeSocket(0);
    const sellerTransport = new PeerConnection({ remotePeerId: buyer.peerId, isInitiator: false });
    sellerTransport.attachRawSocket(sellerSocket as never);
    const rawDeliver = sellerSide.send.bind(sellerSide);
    let queueNextEndMs = 0;
    sellerSocket.write = (data: Uint8Array) => {
      const frame = decodeFrame(data);
      if (queueNextEndMs > 0 && frame?.message.type === MessageType.HttpResponseEnd) {
        const delay = queueNextEndMs;
        queueNextEndMs = 0;
        sellerSocket.writableLength += data.length;
        setTimeout(() => {
          sellerSocket.writableLength = Math.max(0, sellerSocket.writableLength - data.length);
          rawDeliver(data);
        }, delay);
        return true;
      }
      rawDeliver(data);
      return true;
    };
    sellerSide.send = (data: Uint8Array) => sellerTransport.send(data);
    (sellerSide as any).whenFlushed = () => sellerTransport.whenFlushed();
    Object.defineProperty(sellerSide, 'state', { get: () => sellerTransport.state, set: () => {}, configurable: true });

    const sellerPaymentMux = new PaymentMux(sellerSide);
    sellerPaymentMux.onSpendingAuth((p) => { void spm.handleSpendingAuth(buyer.peerId, p, sellerPaymentMux); });
    const sellerVerificationMux = new VerificationMux(sellerSide);
    const { mux: sellerProxyMux } = sellerHandler.handleConnection(sellerSide, buyer.peerId, sellerPaymentMux, sellerVerificationMux);
    wireFrames(sellerSide, { proxy: sellerProxyMux, payment: sellerPaymentMux, verification: sellerVerificationMux });

    const negotiator = new BuyerPaymentNegotiator(buyer, bpm, new DepositsClient({
      rpcUrl: common.rpcUrl,
      contractAddress: DEPOSITS_ADDR,
      usdcAddress: USDC_ADDR,
      evmChainId: CHAIN_ID,
    }), spm.channelsClient, buyerStore, {}, { emit: () => false });
    const buyerProxyMux = new ProxyMux(buyerSide);
    const buyerPaymentMux = negotiator.getOrCreatePaymentMux(seller.peerId, buyerSide);
    const buyerVerificationMux = new VerificationMux(buyerSide);
    wireFrames(buyerSide, { proxy: buyerProxyMux, payment: buyerPaymentMux, verification: buyerVerificationMux });

    const peer: PeerInfo = {
      peerId: seller.peerId,
      lastSeen: Date.now(),
      providers: ['venice'],
      providerPricing: { venice: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { 'video-model': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } },
      providerServiceApiProtocols: { venice: { services: { 'video-model': ['venice-video'] } } },
      providerServiceUnitBillingModels: { venice: { services: { 'video-model': { 'venice-video': videoUnitModel } } } },
    };
    const buyerHandler = new BuyerRequestHandler({}, {
      localPeerId: buyer.peerId,
      negotiator,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => buyerSide,
      getMux: () => buyerProxyMux,
      getVerificationMux: () => buyerVerificationMux,
      registerPaymentMux: () => {},
    });

    const createResp = await buyerHandler.sendRequest(peer, {
      requestId: 'vc-1',
      method: 'POST',
      path: '/api/v1/video/queue',
      headers: { 'content-type': 'application/json', 'x-antseed-service': 'video-model' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'video-model' })),
    });
    expect(createResp.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    const channelId = sellerStore.getActiveChannels(CHANNEL_ROLE.SELLER, CHANNEL_KIND.ONE_OFF)[0]!.sessionId;

    return {
      buyer, seller, spm, sellerHandler, buyerHandler, peer, sellerTransport, fake, channelId,
      queueNextWrite: (ms: number) => { queueNextEndMs = ms; },
    };
  }

  it('charges a video download when the peer closes right after the final frame leaves during drain', async () => {
    const h = await setupVideo(1.0);
    let draining!: Promise<boolean>;
    const origDrainDownload = ProxyMux.prototype.drainDownload;
    vi.spyOn(ProxyMux.prototype, 'drainDownload').mockImplementation(function (this: ProxyMux, reqId) {
      draining ??= h.sellerHandler.drain(5_000);
      h.queueNextWrite(2);
      return origDrainDownload.call(this, reqId);
    });

    const dl = await h.buyerHandler.sendRequest(h.peer, {
      requestId: 'dl-1a',
      method: 'POST',
      path: '/api/v1/video/retrieve',
      headers: {
        'content-type': 'application/json',
        'x-antseed-service': 'video-model',
        [VIDEO_DOWNLOAD_STREAM_HEADER]: VIDEO_DOWNLOAD_STREAM_VERSION,
      },
      body: new TextEncoder().encode(JSON.stringify({ queue_id: 'job-1' })),
    }, { onResponseChunk: () => {} });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['x-antseed-video-delivered']).toBe('1');

    h.sellerTransport.close();
    expect(await draining).toBe(true);
    expect(h.spm.getCumulativeSpend(h.channelId)).toBe(1_000_000n);
  });

  it('charges a video download that flushed before the drain deadline even if drain expires during flush polling', async () => {
    const h = await setupVideo(1.0);
    let draining!: Promise<boolean>;
    const origDrainDownload = ProxyMux.prototype.drainDownload;
    vi.spyOn(ProxyMux.prototype, 'drainDownload').mockImplementation(function (this: ProxyMux, reqId) {
      draining ??= h.sellerHandler.drain(5);
      h.queueNextWrite(2);
      return origDrainDownload.call(this, reqId);
    });

    const dl = await h.buyerHandler.sendRequest(h.peer, {
      requestId: 'dl-1b',
      method: 'POST',
      path: '/api/v1/video/retrieve',
      headers: {
        'content-type': 'application/json',
        'x-antseed-service': 'video-model',
        [VIDEO_DOWNLOAD_STREAM_HEADER]: VIDEO_DOWNLOAD_STREAM_VERSION,
      },
      body: new TextEncoder().encode(JSON.stringify({ queue_id: 'job-1' })),
    }, { onResponseChunk: () => {} });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['x-antseed-video-delivered']).toBe('1');

    expect(await draining).toBe(false);
    // The buyer signs at once, which closes the channel at the price.
    await vi.waitFor(() => expect(h.fake.chain.get(h.channelId)).toMatchObject({ settled: 1_000_000n, status: 2 }));
  });

  it('collects final spending authorizations for completed buyers when another request times out drain', async () => {
    const buyerA = makeId();
    const buyerB = makeId();
    const seller = makeId();
    const store = new ChannelStore(join(tmpDir, 'seller-cotenant'));
    cleanups.push(() => store.close());

    const spm = new SellerPaymentManager(seller, {
      rpcUrl: 'http://127.0.0.1:1',
      chainId: CHAIN_ID,
      channelsContractAddress: CHANNELS_ADDR,
      dataDir: join(tmpDir, 'seller-cotenant'),
    }, store);

    const chain = new Map<string, { deposit: bigint; settled: bigint; status: number }>();
    vi.spyOn(spm.channelsClient, 'reserve').mockImplementation(async (_s, buyerAddr, salt, maxAmount) => {
      const ch = computeChannelId(buyerAddr, seller.wallet.address, salt);
      chain.set(ch, { deposit: maxAmount, settled: 0n, status: 1 });
      return '0xreserve';
    });
    vi.spyOn(spm.channelsClient, 'getSession').mockImplementation(async (ch) => {
      const c = chain.get(ch) ?? { deposit: 0n, settled: 0n, status: 0 };
      return {
        buyer: buyerA.wallet.address,
        seller: seller.wallet.address,
        deposit: c.deposit,
        settled: c.settled,
        metadataHash: '0x' + '00'.repeat(32),
        deadline: 0n,
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: c.status,
      };
    });

    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const openFor = async (buyer: Identity, saltHex: string) => {
      const ch = computeChannelId(buyer.wallet.address, seller.wallet.address, saltHex);
      const sig = await signReserve(buyer, ch, FIRST_SIGN_CAP, deadline);
      const mux = { sendAuthAck: vi.fn(), sendNeedAuth: vi.fn() } as any;
      await spm.handleSpendingAuth(buyer.peerId, {
        channelId: ch,
        cumulativeAmount: '0',
        metadataHash: keccak256(encodeMetadata(ZERO_METADATA)),
        metadata: encodeMetadata(ZERO_METADATA),
        spendingAuthSig: sig,
        reserveSalt: saltHex,
        reserveMaxAmount: FIRST_SIGN_CAP.toString(),
        reserveDeadline: deadline,
      }, mux);
      return ch;
    };
    const chA = await openFor(buyerA, '0x' + '0a'.repeat(32));
    await openFor(buyerB, '0x' + '0b'.repeat(32));

    let finishA!: () => void;
    let startedA = false;
    let startedB = false;
    const provider: Provider = {
      name: 'openai',
      services: ['model'],
      maxConcurrency: 10,
      pricing: { defaults: { inputUsdPerMillion: 100, outputUsdPerMillion: 100 } },
      getCapacity: () => ({ current: 0, max: 10 }),
      handleRequest: vi.fn(async (req: SerializedHttpRequest) => {
        if (req.requestId === 'req-A') {
          startedA = true;
          await new Promise<void>((r) => { finishA = r; });
        } else {
          startedB = true;
          await new Promise<void>(() => {});
        }
        return {
          requestId: req.requestId,
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            choices: [{ message: { content: 'ok' } }],
            usage: { prompt_tokens: 1000, completion_tokens: 1000 },
          })),
        };
      }),
    };

    const handler = new SellerRequestHandler({
      identity: seller,
      providers: [provider],
      sellerPaymentManager: spm,
      channelsClient: spm.channelsClient,
      sessionTracker: null,
      announcer: null,
      emit: () => false,
    });

    let connAClosed = false;
    const framesA: Uint8Array[] = [];
    const connA = {
      state: ConnectionState.Open,
      hasRemoteCapability: () => false,
      send: (f: Uint8Array) => framesA.push(f),
      close: () => { connAClosed = true; connA.state = ConnectionState.Closed; },
      drainOutgoing: async () => true,
    } as any;
    const connB = {
      state: ConnectionState.Open,
      hasRemoteCapability: () => false,
      send: () => {},
      close: () => { connB.state = ConnectionState.Closed; },
      drainOutgoing: async () => true,
    } as any;

    const pmuxA = {
      sendNeedAuth: vi.fn((payload: any) => {
        setTimeout(async () => {
          if (connAClosed) return;
          const metadata = encodeMetadata(ZERO_METADATA);
          const metadataHash = computeMetadataHash(ZERO_METADATA);
          const sig = await signSpendingAuth(buyerA.wallet, makeChannelsDomain(CHAIN_ID, CHANNELS_ADDR), {
            channelId: chA,
            cumulativeAmount: BigInt(payload.requiredCumulativeAmount),
            metadataHash,
          });
          await spm.handleSpendingAuth(buyerA.peerId, {
            channelId: chA,
            cumulativeAmount: payload.requiredCumulativeAmount,
            metadataHash,
            metadata,
            spendingAuthSig: sig,
          }, pmuxA as any);
        }, 30);
      }),
      sendPaymentRequired: vi.fn(),
    };
    const pmuxB = { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() };
    const { mux: muxA } = handler.handleConnection(connA, buyerA.peerId, pmuxA as any, {} as any);
    const { mux: muxB } = handler.handleConnection(connB, buyerB.peerId, pmuxB as any, {} as any);

    const makeChat = (idVal: string): SerializedHttpRequest => ({
      requestId: idVal,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ model: 'model', messages: [{ role: 'user', content: 'hi' }] })),
    });
    void muxA.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest(makeChat('req-A')) });
    void muxB.handleFrame({ type: MessageType.HttpRequest, messageId: 1, payload: encodeHttpRequest(makeChat('req-B')) });
    await vi.waitFor(() => expect(startedA && startedB).toBe(true));

    const node = new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs: 50 });
    Object.assign(node, {
      _started: true,
      _sellerHandler: handler,
      _sellerPaymentManager: spm,
      _connectionManager: {
        connections: new Map([[buyerA.peerId, connA], [buyerB.peerId, connB]]),
        getConnection: (p: PeerId) => p === buyerA.peerId ? connA : connB,
        closeAll: () => { connA.close(); connB.close(); },
      },
    });

    const stopping = node.stop();
    setTimeout(() => finishA(), 35);
    await stopping;
    await new Promise((r) => setTimeout(r, 50));

    expect(framesA).toHaveLength(1);
    expect(decodeHttpResponse(decodeFrame(framesA[0]!)!.message.payload).statusCode).toBe(200);
    expect(spm.getAcceptedCumulative(chA)).toBe(200_000n);
  });

  it('closes an unclaimed one-off video channel on a clean seller drain', async () => {
    const buyer = makeId();
    const seller = makeId();
    const store = new ChannelStore(join(tmpDir, 'seller-unclaimed'));
    cleanups.push(() => store.close());

    const spm = new SellerPaymentManager(seller, {
      rpcUrl: 'http://127.0.0.1:1',
      chainId: CHAIN_ID,
      channelsContractAddress: CHANNELS_ADDR,
      dataDir: join(tmpDir, 'seller-unclaimed'),
    }, store);
    const fake = fakeChannelChain(spm.channelsClient, {
      buyerAddress: buyer.wallet.address,
      sellerAddress: seller.wallet.address,
      firstSignCap: FIRST_SIGN_CAP,
    });

    spm.registerOneOffPlan(buyer.peerId, 'vid-clean', {
      openingReserveAmount: '800000',
      requiredCumulativeAmount: '0',
      requestCost: '800000',
    });
    const salt = '0x' + '61'.repeat(32);
    const channelId = computeChannelId(buyer.wallet.address, seller.wallet.address, salt);
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const openSig = await signReserve(buyer, channelId, 800_000n, deadline);
    expect(await spm.handleSpendingAuth(buyer.peerId, {
      channelId,
      cumulativeAmount: '0',
      metadataHash: keccak256(encodeMetadata(ZERO_METADATA)),
      metadata: encodeMetadata(ZERO_METADATA),
      spendingAuthSig: openSig,
      reserveSalt: salt,
      reserveMaxAmount: '800000',
      reserveDeadline: deadline,
      oneOffRequestId: 'vid-clean',
    }, { sendAuthAck: vi.fn() } as any)).toBe('reserved');

    const handler = new SellerRequestHandler({
      identity: seller,
      providers: [],
      sellerPaymentManager: spm,
      channelsClient: spm.channelsClient,
      sessionTracker: null,
      announcer: null,
      emit: () => false,
    });

    expect(await handler.drain(500)).toBe(true);
    await spm.waitForUnusedOneOffCloses(1_000);
    expect(fake.chain.get(channelId)).toMatchObject({ settled: 0n, status: 2 });
  });

  it('closes a one-off channel whose reserve is mined only after a clean drain', async () => {
    const buyer = makeId();
    const seller = makeId();
    const store = new ChannelStore(join(tmpDir, 'seller-late-reserve'));
    cleanups.push(() => store.close());
    const spm = new SellerPaymentManager(seller, {
      rpcUrl: 'http://127.0.0.1:1',
      chainId: CHAIN_ID,
      channelsContractAddress: CHANNELS_ADDR,
      dataDir: join(tmpDir, 'seller-late-reserve'),
    }, store);
    const fake = fakeChannelChain(spm.channelsClient, {
      buyerAddress: buyer.wallet.address,
      sellerAddress: seller.wallet.address,
      firstSignCap: FIRST_SIGN_CAP,
    });
    const land = fake.reserve.getMockImplementation()!;
    let mine!: () => void;
    fake.reserve.mockImplementation(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => { mine = resolve; });
      return land(...args);
    });
    spm.registerOneOffPlan(buyer.peerId, 'vid-late', { openingReserveAmount: '800000', requiredCumulativeAmount: '0', requestCost: '800000' });
    const salt = '0x' + '62'.repeat(32);
    const channelId = computeChannelId(buyer.wallet.address, seller.wallet.address, salt);
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const opening = spm.handleSpendingAuth(buyer.peerId, {
      channelId,
      cumulativeAmount: '0',
      metadataHash: keccak256(encodeMetadata(ZERO_METADATA)),
      metadata: encodeMetadata(ZERO_METADATA),
      spendingAuthSig: await signReserve(buyer, channelId, 800_000n, deadline),
      reserveSalt: salt,
      reserveMaxAmount: '800000',
      reserveDeadline: deadline,
      oneOffRequestId: 'vid-late',
    }, { sendAuthAck: vi.fn() } as any);
    await vi.waitFor(() => expect(fake.reserve).toHaveBeenCalledOnce());
    const handler = new SellerRequestHandler({
      identity: seller, providers: [], sellerPaymentManager: spm, channelsClient: spm.channelsClient, sessionTracker: null, announcer: null, emit: () => false,
    });
    spm.beginDrain();
    expect(await handler.drain(500)).toBe(true);
    mine();
    await opening;
    await spm.waitForUnusedOneOffCloses(1_000);
    expect(fake.chain.get(channelId)).toMatchObject({ settled: 0n, status: 2 });
  });

  /** A seller with its own store, asked for an $0.80 video channel. `fake` is the chain it and its restarts see. */
  async function sellerOpeningOneOff(name: string, options: { reserveDeadline?: number } = {}) {
    const buyer = makeId();
    const seller = makeId();
    const dataDir = join(tmpDir, name);
    const config = { rpcUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, channelsContractAddress: CHANNELS_ADDR, dataDir };
    const openStore = () => {
      const store = new ChannelStore(dataDir);
      cleanups.push(() => store.close());
      return store;
    };
    const store = openStore();
    const onReserveFailed = vi.fn();
    const spm = new SellerPaymentManager(seller, { ...config, onReserveFailed }, store);
    const real = { reserve: spm.channelsClient.reserve.bind(spm.channelsClient), close: spm.channelsClient.close.bind(spm.channelsClient), topUp: spm.channelsClient.topUp.bind(spm.channelsClient) };
    const fake = fakeChannelChain(spm.channelsClient, { buyerAddress: buyer.wallet.address, sellerAddress: seller.wallet.address, firstSignCap: FIRST_SIGN_CAP });
    const salt = '0x' + '63'.repeat(32);
    const channelId = computeChannelId(buyer.wallet.address, seller.wallet.address, salt);
    const deadline = options.reserveDeadline ?? Math.floor(Date.now() / 1000) + 3600;
    const spendingAuthSig = await signReserve(buyer, channelId, 800_000n, deadline);
    const sendAuthAck = vi.fn();
    const reserveAuth = {
      channelId, cumulativeAmount: '0', metadataHash: keccak256(encodeMetadata(ZERO_METADATA)), metadata: encodeMetadata(ZERO_METADATA),
      spendingAuthSig, reserveSalt: salt, reserveMaxAmount: '800000', reserveDeadline: deadline,
    };
    const open = (requestId = 'video') => {
      spm.registerOneOffPlan(buyer.peerId, requestId, { openingReserveAmount: '800000', requiredCumulativeAmount: '0', requestCost: '800000' });
      return spm.handleSpendingAuth(buyer.peerId, { ...reserveAuth, oneOffRequestId: requestId }, { sendAuthAck } as any);
    };
    /** The same ReserveAuth, sent for a session channel. */
    const openSession = () => spm.handleSpendingAuth(buyer.peerId, reserveAuth, { sendAuthAck } as any);
    /** The seller's next start: its store opened again, the same chain. */
    const restart = () => {
      const reopened = openStore();
      const restarted = new SellerPaymentManager(seller, config, reopened);
      Object.assign(restarted, { _channelsClient: { ...spm.channelsClient, getSession: spm.channelsClient.getSession, close: (...args: unknown[]) => fake.close(...args), topUp: fake.topUp } });
      return { spm: restarted, store: reopened };
    };
    const node = (shutdownDrainTimeoutMs: number) => Object.assign(new AntseedNode({ role: 'seller', shutdownDrainTimeoutMs }), {
      _started: true, _sellerPaymentManager: spm, _channelStore: store,
      _sellerHandler: new SellerRequestHandler({
        identity: seller, providers: [], sellerPaymentManager: spm, channelsClient: spm.channelsClient, sessionTracker: null, announcer: null, emit: () => false,
      }),
    });
    return { buyer, seller, store, spm, real, fake, channelId, open, openSession, restart, node, sendAuthAck, onReserveFailed };
  }

  it.each([
    ['before', true], ['after', false],
  ])('closes at the next start a one-off channel whose reserve is mined while the seller stops, %s that start', async (_when, landsFirst) => {
    const h = await sellerOpeningOneOff(`reserve-${landsFirst}`);
    const land = h.fake.reserve.getMockImplementation()!;
    let mine!: () => void;
    h.fake.reserve.mockImplementation(async (...args: unknown[]) => {
      if (landsFirst) await land(...args);
      await new Promise<void>((resolve) => { mine = resolve; });
      if (!landsFirst) await land(...args);
    });
    const opening = h.open();
    await vi.waitFor(() => expect(mine).toBeDefined());
    await h.node(20).stop();
    if (landsFirst) {
      mine();
      expect(await opening).toBe('rejected');
    }

    const next = h.restart();
    await next.spm.validateHydratedChannels();
    if (!landsFirst) {
      expect(next.store.getChannel(h.channelId)?.status).toBe('active');
      mine();
      await opening;
      await next.spm.checkTimeouts();
    }
    expect(h.fake.chain.get(h.channelId)).toMatchObject({ settled: 0n, status: 2 });
    expect(next.store.getChannel(h.channelId)).toMatchObject({ status: 'settled', settledAmount: '0' });
  });

  it('forgets a one-off channel whose reserve never lands, once it no longer can', async () => {
    const h = await sellerOpeningOneOff('reserve-never');
    h.fake.reserve.mockImplementation(() => new Promise(() => {}));
    void h.open();
    await vi.waitFor(() => expect(h.fake.reserve).toHaveBeenCalledOnce());
    await h.node(20).stop();
    const next = h.restart();
    const startedAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(startedAt + 3600_000);
      await next.spm.validateHydratedChannels();
      expect(next.store.getChannel(h.channelId)?.status).toBe('active');
      vi.setSystemTime(startedAt + 3600_000 + 6 * 60_000);
      await next.spm.checkTimeouts();
      expect(next.store.getChannel(h.channelId)).toBeNull();
      expect(h.fake.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['its gas estimate fails', 'eth_estimateGas', new Error('rpc unavailable'), false],
    ['the node refuses it', 'eth_sendRawTransaction', new Error('in-flight transaction limit reached for delegated accounts'), false],
    ['the answer to sending it is lost', 'eth_sendRawTransaction', new Error('timeout'), true],
  ])('keeps a one-off channel stored after a failed reserve only if it was sent: %s', async (_what, failing, error, kept) => {
    const h = await sellerOpeningOneOff(`failed-${kept}-${failing}`);
    h.fake.reserve.mockImplementation(((...args: Parameters<typeof h.real.reserve>) => h.real.reserve(...args)) as any);
    stubWalletRpc(h.spm.channelsClient, (method) => { if (method === failing) throw error; });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const opening = h.open();
    try {
      await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(5_000); expect(h.onReserveFailed).toHaveBeenCalledOnce(); }, { timeout: 4_000 });
    } finally {
      vi.useRealTimers();
    }
    expect(await opening).toBe('rejected');
    expect(h.sendAuthAck).not.toHaveBeenCalled();
    expect(h.store.getChannel(h.channelId)?.createPending ?? false).toBe(kept);
    if (!kept) return;
    // It was mined after all: the seller, still running, gives it back.
    h.fake.chain.set(h.channelId, { deposit: 800_000n, settled: 0n, status: 1 });
    await h.spm.checkTimeouts();
    expect(h.fake.chain.get(h.channelId)).toMatchObject({ settled: 0n, status: 2 });
  });

  it('leaves the stored channel alone when a one-off channel is asked for under its id', async () => {
    const h = await sellerOpeningOneOff('same-id');
    const stored = {
      sessionId: h.channelId, peerId: h.buyer.peerId, role: CHANNEL_ROLE.SELLER, sellerEvmAddr: h.seller.wallet.address, buyerEvmAddr: h.buyer.wallet.address,
      nonce: 0, authMax: '500000', previousConsumption: '800000', deadline: 1, previousSessionId: '', tokensDelivered: '500000', requestCount: 3,
      reservedAt: 1, settledAt: null, settledAmount: null, status: 'active', latestSpendingAuthSig: '0xsigned', createdAt: 1, updatedAt: 1,
    } as const;
    h.store.upsertChannel(stored);
    h.fake.reserve.mockRejectedValue(new Error('execution reverted: ChannelExists'));
    expect(await h.open()).toBe('rejected');
    expect(h.store.getChannel(h.channelId)).toMatchObject({ authMax: '500000', latestSpendingAuthSig: '0xsigned', status: 'active' });
  });

  const IN_FLIGHT_LIMIT = new Error('in-flight transaction limit reached for delegated accounts');

  it('keeps a session channel that opens while a one-off channel is asked for under its id', async () => {
    const h = await sellerOpeningOneOff('session-first');
    const land = h.fake.reserve.getMockImplementation()!;
    const mine: Array<() => void> = [];
    h.fake.reserve.mockImplementation(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => { mine.push(resolve); });
      return land(...args);
    });
    const session = h.openSession();
    await vi.waitFor(() => expect(mine).toHaveLength(1));
    const oneOff = h.open();
    await vi.waitFor(() => expect(mine).toHaveLength(2));
    mine[0]!();
    expect(await session).toBe('reserved');
    h.spm.recordSpend(h.channelId, 100_000n);
    mine[1]!();
    expect(await oneOff).toBe('rejected');

    expect(h.spm.getChannelByPeer(h.buyer.peerId)).toMatchObject({ sessionId: h.channelId, channelKind: CHANNEL_KIND.PAID });
    expect(h.spm.hasSession(h.buyer.peerId)).toBe(true);
    expect(h.spm.getReserveMax(h.channelId)).toBe(800_000n);
    expect(h.spm.getCumulativeSpend(h.channelId)).toBe(100_000n);
    expect(h.spm.isOneOffChannel(h.channelId)).toBe(false);
  });

  it('leaves a session channel alone when the periodic check listed its id as a one-off channel before', async () => {
    const h = await sellerOpeningOneOff('listed-before');
    const land = h.fake.reserve.getMockImplementation()!;
    const mine: Array<() => void> = [];
    h.fake.reserve.mockImplementation(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => { mine.push(resolve); });
      return land(...args);
    });
    const session = h.openSession();
    await vi.waitFor(() => expect(mine).toHaveLength(1));
    const oneOff = h.open();
    await vi.waitFor(() => expect(mine).toHaveLength(2));
    // A newer accepted video of another buyer: the check reads it first.
    const newer = '0x' + '99'.repeat(32);
    h.fake.chain.set(newer, { deposit: 800_000n, settled: 0n, status: 1 });
    h.store.upsertChannel({
      ...h.store.getChannel(h.channelId)!, sessionId: newer, peerId: makeId().peerId, oneOffRequestId: 'newer',
      requestCount: 1, createPending: false, createdAt: Date.now() + 1_000,
    });
    const read = vi.mocked(h.spm.channelsClient.getSession).getMockImplementation()!;
    let answer!: () => void;
    vi.mocked(h.spm.channelsClient.getSession).mockImplementationOnce(async (channelId) => {
      expect(channelId).toBe(newer);
      await new Promise<void>((resolve) => { answer = resolve; });
      return read(channelId);
    });
    const check = h.spm.checkTimeouts();
    await vi.waitFor(() => expect(answer).toBeDefined());
    mine[0]!();
    expect(await session).toBe('reserved');
    mine[1]!();
    expect(await oneOff).toBe('rejected');
    answer();
    await check;
    expect(h.spm.isOneOffChannel(h.channelId)).toBe(false);

    // Nor does a later check close it as a video that never started.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await h.spm.checkTimeouts();
    } finally {
      vi.useRealTimers();
    }
    expect(h.fake.close).not.toHaveBeenCalled();
    expect(h.spm.getChannelByPeer(h.buyer.peerId)?.sessionId).toBe(h.channelId);
  });

  it('never counts a buyer as paying without a channel when the periodic check runs between its reserve and the receipt', async () => {
    const h = await sellerOpeningOneOff('before-receipt');
    const land = h.fake.reserve.getMockImplementation()!;
    let mine!: () => void;
    let receipt!: () => void;
    h.fake.reserve.mockImplementationOnce(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => { mine = resolve; });
      await land(...args);
      await new Promise<void>((resolve) => { receipt = resolve; });
      return '0xsession';
    });
    // The one-off reserve is sent and its answer lost, so its row stays.
    h.fake.reserve.mockImplementationOnce(async (...args: unknown[]) => {
      (args[6] as (broadcasting: boolean) => void)(true);
      throw new Error('answer lost');
    });
    const session = h.openSession();
    await vi.waitFor(() => expect(mine).toBeDefined());
    expect(await h.open()).toBe('rejected');
    mine();
    await vi.waitFor(() => expect(receipt).toBeDefined());
    const close = h.fake.close.getMockImplementation()!;
    let closeMined!: () => void;
    h.fake.close.mockImplementationOnce(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => { closeMined = resolve; });
      return close(...args);
    });
    const check = h.spm.checkTimeouts();
    await vi.waitFor(() => expect(closeMined).toBeDefined());
    receipt();
    expect(await session).toBe('reserved');
    closeMined();
    await check;
    expect(h.spm.hasSession(h.buyer.peerId)).toBe(h.spm.getChannelByPeer(h.buyer.peerId) !== null);
    // The channel was given back, so the buyer has to open another one.
    await h.spm.checkTimeouts();
    expect(h.spm.hasSession(h.buyer.peerId)).toBe(false);
  });

  it('keeps a session channel that opens right after a one-off channel asked for under its id found the id free', async () => {
    const h = await sellerOpeningOneOff('same-moment');
    const land = h.fake.reserve.getMockImplementation()!;
    let mine!: () => void;
    h.fake.reserve.mockImplementationOnce(async (...args: unknown[]) => {
      await new Promise<void>((resolve) => { mine = resolve; });
      return land(...args);
    });
    const session = h.openSession();
    h.fake.reserve.mockImplementationOnce(async (...args: unknown[]) => { await session; return land(...args); });
    await vi.waitFor(() => expect(mine).toBeDefined());
    // Anything the one-off open waits for after its check of the id is answered only once the session is open.
    const inner = h.spm as unknown as { _paymentAddresses: () => Promise<unknown> };
    const addresses = inner._paymentAddresses.bind(h.spm);
    const lookUp = h.store.getChannelIgnoringCase.bind(h.store);
    vi.spyOn(h.store, 'getChannelIgnoringCase').mockImplementationOnce((channelId) => {
      const found = lookUp(channelId);
      inner._paymentAddresses = () => session.then(addresses);
      setImmediate(() => { inner._paymentAddresses = addresses; mine(); });
      return found;
    });
    expect(await h.open()).toBe('rejected');
    expect(await session).toBe('reserved');
    expect(h.spm.getChannelByPeer(h.buyer.peerId)?.sessionId).toBe(h.channelId);
  });

  it('does not take a one-off channel for a session channel when it opened during the read of its id', async () => {
    const h = await sellerOpeningOneOff('opened-during-read');
    const read = vi.mocked(h.spm.channelsClient.getSession).getMockImplementation()!;
    let answer!: () => void;
    vi.mocked(h.spm.channelsClient.getSession).mockImplementationOnce(async (channelId) => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return read(channelId);
    });
    const metadata = encodeMetadata(ZERO_METADATA);
    const metadataHash = keccak256(metadata);
    const session = h.spm.handleSpendingAuth(h.buyer.peerId, {
      channelId: h.channelId, cumulativeAmount: '0', metadataHash, metadata,
      spendingAuthSig: await h.buyer.wallet.signTypedData(makeChannelsDomain(CHAIN_ID, CHANNELS_ADDR), SPENDING_AUTH_TYPES, { channelId: h.channelId, cumulativeAmount: 0n, metadataHash }),
    }, { sendAuthAck: vi.fn() } as any);
    await vi.waitFor(() => expect(answer).toBeDefined());
    expect(await h.open()).toBe('reserved');
    answer();
    expect(await session).toBe('rejected');
    expect(h.store.getChannel(h.channelId)).toMatchObject({ channelKind: CHANNEL_KIND.ONE_OFF, status: 'active' });
    expect(h.spm.hasSession(h.buyer.peerId)).toBe(false);
  });

  it('opens one channel for a plan when two are asked for at once', async () => {
    const h = await sellerOpeningOneOff('one-plan');
    const salt = '0x' + '64'.repeat(32);
    const channelId = computeChannelId(h.buyer.wallet.address, h.seller.wallet.address, salt);
    const reserveDeadline = Math.floor(Date.now() / 1000) + 3600;
    const metadata = encodeMetadata(ZERO_METADATA);
    const second = {
      channelId, cumulativeAmount: '0', metadataHash: keccak256(metadata), metadata, spendingAuthSig: await signReserve(h.buyer, channelId, 800_000n, reserveDeadline),
      reserveSalt: salt, reserveMaxAmount: '800000', reserveDeadline, oneOffRequestId: 'video',
    };
    const outcomes = await Promise.all([h.open(), h.spm.handleSpendingAuth(h.buyer.peerId, second, { sendAuthAck: vi.fn() } as any)]);
    expect(outcomes).toEqual(['reserved', 'rejected']);
    expect(h.fake.chain.size).toBe(1);
  });

  it('opens no session channel under the id of a one-off channel that is being opened', async () => {
    const h = await sellerOpeningOneOff('one-off-first');
    h.fake.reserve.mockRejectedValueOnce(IN_FLIGHT_LIMIT);
    const oneOff = h.open();
    await vi.waitFor(() => expect(h.fake.reserve).toHaveBeenCalledOnce());
    // The one-off reserve waits to be sent again.
    expect(await h.openSession()).toBe('rejected');
    expect(await oneOff).toBe('reserved');
    expect(h.store.getChannel(h.channelId)).toMatchObject({ channelKind: CHANNEL_KIND.ONE_OFF, createPending: true, status: 'active' });
    expect(h.spm.hasSession(h.buyer.peerId)).toBe(false);
  });

  it('forgets a one-off channel whose reserve was refused when the stop begins before it is sent again', async () => {
    const h = await sellerOpeningOneOff('refused-then-stop');
    h.fake.reserve.mockImplementation(((...args: Parameters<typeof h.real.reserve>) => h.real.reserve(...args)) as any);
    let refused = 0;
    stubWalletRpc(h.spm.channelsClient, (method) => { if (method === 'eth_sendRawTransaction') { refused += 1; throw IN_FLIGHT_LIMIT; } });
    const opening = h.open();
    await vi.waitFor(() => expect(refused).toBe(1));
    h.spm.beginDrain();
    expect(await opening).toBe('rejected');
    expect(refused).toBe(1);
    expect(h.store.getChannel(h.channelId)).toBeNull();
  });

  /** Rejections nobody handles, which end the seller's process; collected here in place of the test runner's own listener. */
  function collectUnhandled(): unknown[] {
    const unhandled: unknown[] = [];
    const before = process.listeners('unhandledRejection');
    const collect = (reason: unknown): void => { unhandled.push(reason); };
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', collect);
    cleanups.push(() => {
      process.off('unhandledRejection', collect);
      for (const listener of before) process.on('unhandledRejection', listener);
    });
    return unhandled;
  }
  const turns = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

  it('ends quietly when the stop comes while the periodic check waits for a close', async () => {
    const h = await sellerOpeningOneOff('periodic-check');
    const { sent } = neverMined(h);
    const unhandled = collectUnhandled();
    const dataDir = join(tmpDir, 'periodic-node');
    const node = new AntseedNode({ role: 'seller', dataDir, shutdownDrainTimeoutMs: 20, payments: { enabled: true, rpcUrl: 'http://127.0.0.1:1', channelsAddress: CHANNELS_ADDR, chainId: CHAIN_ID } as any });
    const inner = node as any;
    Object.assign(inner, { _identity: h.seller, _started: true });
    const startupClient = vi.spyOn(SellerPaymentManager.prototype, 'channelsClient', 'get').mockReturnValue({ getBlockNumber: async () => 1 } as any);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      await inner._initializePayments(dataDir);
      startupClient.mockRestore();
      Object.assign(inner._sellerPaymentManager, { _channelsClient: h.spm.channelsClient, pollCloseRequested: async () => 1 });
      // An accepted video past its 24 hours, which the next check closes.
      const old = Date.now() - 25 * 3600_000;
      h.fake.chain.set(h.channelId, { deposit: 800_000n, settled: 0n, status: 1 });
      inner._channelStore.upsertChannel({
        sessionId: h.channelId, peerId: h.buyer.peerId, role: CHANNEL_ROLE.SELLER, channelKind: CHANNEL_KIND.ONE_OFF, oneOffRequestId: 'video',
        sellerEvmAddr: h.seller.wallet.address, buyerEvmAddr: h.buyer.wallet.address, nonce: 0, authMax: '0', previousConsumption: '800000',
        deadline: Math.floor(Date.now() / 1000) + 3600, previousSessionId: '', tokensDelivered: '0', requestCount: 1, reservedAt: old,
        settledAt: null, settledAmount: null, status: 'active', createPending: false, createdAt: old, updatedAt: old,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      const stopping = node.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      await stopping;
      await turns();
    } finally {
      vi.useRealTimers();
    }
    expect(unhandled).toEqual([]);
  });

  it('ends quietly when the stop comes while the close a buyer asked for is being mined', async () => {
    const h = await sellerOpeningOneOff('close-request');
    expect(await h.openSession()).toBe('reserved');
    h.store.upsertChannel({
      ...h.store.getChannel(h.channelId)!, authMax: '500000', tokensDelivered: '500000', requestCount: 1,
      latestSpendingAuthSig: '0x' + '11'.repeat(64) + '1b', latestBuyerSig: '0x' + '11'.repeat(64) + '1b',
    });
    const { sent } = neverMined(h);
    const unhandled = collectUnhandled();
    const conn = new PeerConnection({ remotePeerId: h.buyer.peerId as PeerId, isInitiator: false });
    (conn as any)._state = ConnectionState.Open;
    const realSend = conn.send.bind(conn);
    // Closed, it throws as the real one does.
    const answers = vi.spyOn(conn, 'send').mockImplementation((data) => { if (conn.state !== ConnectionState.Open) realSend(data); });
    const node = Object.assign(h.node(20), {
      _connectionManager: { connections: new Map([[h.buyer.peerId, conn]]), getConnection: () => conn, closeAll: () => conn.close() },
    });
    (node as any)._handleIncomingConnection(conn);
    new PaymentMux({ send: (frame: Uint8Array) => conn.emit('message', frame) } as any)
      .sendCloseChannelRequest({ version: 1, channelId: h.channelId });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await node.stop();
    await vi.waitFor(() => expect(answers).toHaveBeenCalled());
    await turns();
    expect(unhandled).toEqual([]);
  });

  /** The real client on an RPC that never shows a receipt; `sent` are the transactions it took. */
  const neverMined = (h: Awaited<ReturnType<typeof sellerOpeningOneOff>>) => {
    h.fake.close.mockImplementation(((...args: Parameters<typeof h.real.close>) => h.real.close(...args)) as any);
    h.fake.topUp.mockImplementation(((...args: Parameters<typeof h.real.topUp>) => h.real.topUp(...args)) as any);
    const sent = stubWalletRpc(h.spm.channelsClient, () => {});
    const reads = vi.mocked((h.spm.channelsClient.provider as any).getTransactionReceipt).mockResolvedValue(null);
    return { sent, reads };
  };

  it('neither reads, sends nor waits any more for the close of an unused video channel once the stop is over, and keeps it for the next start', async () => {
    const h = await sellerOpeningOneOff('close-pending');
    expect(await h.open()).toBe('reserved');
    const land = h.fake.close.getMockImplementation()!;
    const { sent, reads } = neverMined(h);
    vi.useFakeTimers();
    try {
      const stopping = h.node(20).stop();
      await vi.advanceTimersByTimeAsync(10_000);
      await stopping;
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(0);
      const readsAtStop = reads.mock.calls.length;
      expect(readsAtStop).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(126_000);
      expect(sent).toHaveLength(1);
      expect(reads).toHaveBeenCalledTimes(readsAtStop);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    h.fake.close.mockImplementation(land);
    const next = h.restart();
    expect(next.store.getChannel(h.channelId)).toMatchObject({ status: 'active', createPending: true });
    await next.spm.validateHydratedChannels();
    expect(h.fake.chain.get(h.channelId)).toMatchObject({ settled: 0n, status: 2 });
  });

  it('keeps the stored top-up of an accepted video that is not mined when the stop is over', async () => {
    const h = await sellerOpeningOneOff('top-up-pending');
    expect(await h.open()).toBe('reserved');
    // As stored once the provider accepted a create that costs more than the opening reserve.
    h.store.upsertChannel({
      ...h.store.getChannel(h.channelId)!, createPending: false, requestCount: 1, authMax: '680000', latestSpendingAuthSig: '0x' + '11'.repeat(64) + '1b',
      reserveMaxAmount: '4200000', latestReserveAuthSig: '0x' + '22'.repeat(64) + '1b', latestReserveDeadline: Math.floor(Date.now() / 1000) + 3600,
    });
    const restarted = new SellerPaymentManager(h.seller, { rpcUrl: 'http://127.0.0.1:1', chainId: CHAIN_ID, channelsContractAddress: CHANNELS_ADDR, dataDir: tmpDir }, h.store);
    Object.assign(restarted, { _channelsClient: h.spm.channelsClient });
    const { sent } = neverMined(h);
    await restarted.validateHydratedChannels();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // The store stays open for a while after the wait for transactions: a provider takes its time to stop.
    const node = Object.assign(h.node(20), {
      _sellerPaymentManager: restarted,
      _providers: [{ name: 'slow', stop: () => new Promise<void>((resolve) => { setTimeout(resolve, 1_000); }) }],
    });
    vi.useFakeTimers();
    try {
      const stopping = node.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      await stopping;
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(h.restart().store.getChannel(h.channelId)).toMatchObject({ status: 'active', latestReserveAuthSig: '0x' + '22'.repeat(64) + '1b', reserveMaxAmount: '4200000' });
  });

  it('closes an unaccepted one-off channel on restart even after an unsolicited SpendingAuth', async () => {
    const buyer = makeId();
    const seller = makeId();
    const sellerDir = join(tmpDir, 'seller-restart-auth');
    const store = new ChannelStore(sellerDir);
    cleanups.push(() => store.close());

    const spm = new SellerPaymentManager(seller, {
      rpcUrl: 'http://127.0.0.1:1',
      chainId: CHAIN_ID,
      channelsContractAddress: CHANNELS_ADDR,
      dataDir: sellerDir,
    }, store);
    const fake = fakeChannelChain(spm.channelsClient, {
      buyerAddress: buyer.wallet.address,
      sellerAddress: seller.wallet.address,
      firstSignCap: FIRST_SIGN_CAP,
    });

    spm.registerOneOffPlan(buyer.peerId, 'vid-restart', {
      openingReserveAmount: '800000',
      requiredCumulativeAmount: '0',
      requestCost: '800000',
    });
    const salt = '0x' + '77'.repeat(32);
    const channelId = computeChannelId(buyer.wallet.address, seller.wallet.address, salt);
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    const openSig = await signReserve(buyer, channelId, 800_000n, deadline);
    const mux = { sendAuthAck: vi.fn() } as any;
    expect(await spm.handleSpendingAuth(buyer.peerId, {
      channelId,
      cumulativeAmount: '0',
      metadataHash: keccak256(encodeMetadata(ZERO_METADATA)),
      metadata: encodeMetadata(ZERO_METADATA),
      spendingAuthSig: openSig,
      reserveSalt: salt,
      reserveMaxAmount: '800000',
      reserveDeadline: deadline,
      oneOffRequestId: 'vid-restart',
    }, mux)).toBe('reserved');

    const metadata = encodeMetadata(ZERO_METADATA);
    const metadataHash = computeMetadataHash(ZERO_METADATA);
    const sig1 = await signSpendingAuth(buyer.wallet, makeChannelsDomain(CHAIN_ID, CHANNELS_ADDR), {
      channelId,
      cumulativeAmount: 1n,
      metadataHash,
    });
    await spm.handleSpendingAuth(buyer.peerId, {
      channelId,
      cumulativeAmount: '1',
      metadataHash,
      metadata,
      spendingAuthSig: sig1,
    }, mux);

    const restarted = new SellerPaymentManager(seller, {
      rpcUrl: 'http://127.0.0.1:1',
      chainId: CHAIN_ID,
      channelsContractAddress: CHANNELS_ADDR,
      dataDir: sellerDir,
    }, store);
    (restarted as any)._channelsClient = spm.channelsClient;
    await restarted.validateHydratedChannels();

    expect(fake.chain.get(channelId)).toMatchObject({ settled: 0n, status: 2 });
  });

  it('sends no free usage transaction on peer disconnect after stop returns and refuses late opens', async () => {
    const seller = makeId('d5');
    const buyer = makeId('e5');
    const buyer2 = makeId('e6');
    const sellerManager = new SellerFreeUsageManager(seller, {
      rpcUrl: 'http://127.0.0.1:8545',
      freeUsageContractAddress: FREE_USAGE_ADDR,
      chainId: CHAIN_ID,
    });
    const buyerManager = new BuyerFreeUsageManager(buyer, {
      chainId: CHAIN_ID,
      freeUsageContractAddress: FREE_USAGE_ADDR,
      defaultAuthDurationSecs: 3600,
    });
    const peer: PeerInfo = {
      peerId: seller.peerId,
      lastSeen: Date.now(),
      providers: ['openai'],
      providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, services: { 'gpt-free': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } } },
    };

    const openSelector = id('open(address,bytes32,uint256,bytes)').slice(0, 10);
    const recordSelector = id('record(bytes32,uint256,bytes,uint256,bytes)').slice(0, 10);
    const sent = stubWalletRpc(sellerManager.client, async (method, params) => {
      if (method === 'eth_estimateGas' && (params[0]?.data ?? '').startsWith(recordSelector)) {
        throw new Error('503 temporary RPC failure on record');
      }
    });

    const bFrames: Uint8Array[] = [];
    const sFrames: Uint8Array[] = [];
    const bMux = new PaymentMux({ send: (f: Uint8Array) => bFrames.push(f) } as any);
    const sMux = new PaymentMux({ send: (f: Uint8Array) => sFrames.push(f) } as any);
    await buyerManager.prepareOpen(peer, bMux);
    const openPayload = decodeFreeUsageOpen(decodeFrame(bFrames[0]!)!.message.payload);
    sellerManager.handleOpen(buyer.peerId, openPayload, sMux);
    await vi.waitFor(() => expect(sellerManager.hasSession(buyer.peerId)).toBe(true));
    buyerManager.handleAck(seller.peerId, { channelId: openPayload.channelId, acceptedSequence: '0' });
    bFrames.length = 0;
    sFrames.length = 0;
    sellerManager.reportUsageRequest(buyer.peerId, sMux, { requestId: 'req-1', inputTokens: 12, outputTokens: 7, service: 'gpt-free' });
    buyerManager.trackRequestService('req-1', 'gpt-free');
    await buyerManager.handleNeedAuth(seller.peerId, decodeNeedFreeUsageAuth(decodeFrame(sFrames[0]!)!.message.payload), bMux);
    sellerManager.handleAuth(buyer.peerId, decodeFreeUsageAuth(decodeFrame(bFrames[0]!)!.message.payload), sMux);
    await vi.waitFor(() => expect((sellerManager as any)._sessions.get(buyer.peerId)?.pendingRecord).not.toBeNull());

    await sellerManager.stop(30_000);
    expect(sent.map((tx) => tx.data.slice(0, 10))).toEqual([openSelector]);

    // Late FreeUsageOpen after stop must be rejected, and disconnect must not trigger new txs.
    const buyer2Manager = new BuyerFreeUsageManager(buyer2, {
      chainId: CHAIN_ID,
      freeUsageContractAddress: FREE_USAGE_ADDR,
      defaultAuthDurationSecs: 3600,
    });
    const b2Frames: Uint8Array[] = [];
    await buyer2Manager.prepareOpen(peer, new PaymentMux({ send: (f: Uint8Array) => b2Frames.push(f) } as any));
    const s2Frames: Uint8Array[] = [];
    sellerManager.handleOpen(buyer2.peerId, decodeFreeUsageOpen(decodeFrame(b2Frames[0]!)!.message.payload), new PaymentMux({ send: (f: Uint8Array) => s2Frames.push(f) } as any));
    sellerManager.onPeerDisconnect(buyer.peerId);
    await new Promise((r) => setTimeout(r, 80));

    expect(sellerManager.hasSession(buyer2.peerId)).toBe(false);
    expect(s2Frames).toHaveLength(0);
    expect(sent.map((tx) => tx.data.slice(0, 10))).toEqual([openSelector]);
  });
});
