import { describe, expect, it, vi } from 'vitest';
const debug = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../src/utils/debug.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/utils/debug.js')>(),
  debugWarn: debug.warn,
}));
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { id, keccak256, verifyTypedData } from 'ethers';
import { BuyerFreeUsageManager } from '../src/payments/buyer-free-usage-manager.js';
import { SellerFreeUsageManager } from '../src/payments/seller-free-usage-manager.js';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS } from '../src/payments/channel-store.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { decodeFrame } from '../src/p2p/message-protocol.js';
import {
  decodeFreeUsageAck,
  decodeFreeUsageAuth,
  decodeFreeUsageOpen,
  decodeNeedFreeUsageAuth,
} from '../src/p2p/payment-codec.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { stubWalletRpc } from './helpers/stub-wallet-rpc.js';
import { AntseedNode } from '../src/node.js';
import { ConnectionState } from '../src/types/connection.js';
import { MessageType, type FreeUsageAuthPayload, type FreeUsageOpenPayload } from '../src/types/protocol.js';
import { peerIdToAddress, type PeerInfo } from '../src/types/peer.js';
import {
  FREE_USAGE_AUTH_TYPES,
  FREE_USAGE_OPEN_TYPES,
  computeFreeUsageChannelId,
  computeFreeUsageMetadataHash,
  encodeFreeUsageMetadata,
  getServiceMetadataId,
  makeFreeUsageDomain,
  signFreeUsageAuth,
} from '../src/payments/evm/signatures.js';

const CHAIN_ID = 31337;
const FREE_USAGE_ADDRESS = '0x0165878A594ca255338adfa4d48449f69242Eb8F';
const AUTH_SECS = 3600;

const buyer = identityFromPrivateKeyHex('22'.repeat(32));
const seller = identityFromPrivateKeyHex('11'.repeat(32));
const attacker = identityFromPrivateKeyHex('33'.repeat(32));

function makeConn() {
  const frames: Uint8Array[] = [];
  return {
    frames,
    conn: {
      send: vi.fn((frame: Uint8Array) => {
        frames.push(frame);
      }),
    },
  };
}

function freeUsageConfig(overrides: Partial<ConstructorParameters<typeof BuyerFreeUsageManager>[1]> = {}) {
  return {
    chainId: CHAIN_ID,
    freeUsageContractAddress: FREE_USAGE_ADDRESS,
    defaultAuthDurationSecs: AUTH_SECS,
    ...overrides,
  };
}

function sellerConfig(overrides: Partial<ConstructorParameters<typeof SellerFreeUsageManager>[1]> = {}) {
  return {
    rpcUrl: 'http://127.0.0.1:8545',
    freeUsageContractAddress: FREE_USAGE_ADDRESS,
    chainId: CHAIN_ID,
    ...overrides,
  };
}

function sellerPeer(): PeerInfo {
  return {
    peerId: seller.peerId,
    lastSeen: Date.now(),
    providers: ['openai'],
    providerPricing: {
      openai: {
        defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
        services: {
          'gpt-free': { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
        },
      },
    },
  };
}

function decodeSentFrame(frame: Uint8Array) {
  const decoded = decodeFrame(frame);
  if (!decoded) throw new Error('incomplete frame');
  return decoded.message;
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function installMockClient(manager: SellerFreeUsageManager) {
  const client = {
    open: vi.fn(async () => '0xopen'),
    record: vi.fn(async () => '0xrecord'),
    close: vi.fn(async () => '0xclose'),
    getSession: vi.fn(async () => {
      throw new Error('missing session');
    }),
    stopWaiting: vi.fn(),
  };
  (manager as any)._client = client;
  return client;
}

async function prepareOpen(buyerManager: BuyerFreeUsageManager): Promise<FreeUsageOpenPayload> {
  const buyerConn = makeConn();
  const buyerMux = new PaymentMux(buyerConn.conn as any);

  await buyerManager.prepareOpen(sellerPeer(), buyerMux);

  const openFrame = decodeSentFrame(buyerConn.frames[0]!);
  expect(openFrame.type).toBe(MessageType.FreeUsageOpen);
  return decodeFreeUsageOpen(openFrame.payload);
}

async function openSellerSession(
  sellerManager: SellerFreeUsageManager,
  openPayload: FreeUsageOpenPayload,
  sellerMux: PaymentMux,
) {
  sellerManager.handleOpen(buyer.peerId, openPayload, sellerMux);
  await vi.waitFor(() => {
    expect(sellerManager.hasSession(buyer.peerId)).toBe(true);
  });
  // The channel goes on-chain only with the first record.
  expect(sellerManager.client.open).not.toHaveBeenCalled();
}

/** Has the seller ask for usage authorization and the buyer sign it; returns the signed auth. */
async function submitSignedUsage(
  ctx: {
    buyerManager: BuyerFreeUsageManager;
    sellerManager: SellerFreeUsageManager;
    sellerConn: ReturnType<typeof makeConn>;
    sellerMux: PaymentMux;
    buyerConn: ReturnType<typeof makeConn>;
    buyerMux: PaymentMux;
  },
  requestId: string,
  tokens: { inputTokens: number; outputTokens: number; failed?: boolean } = { inputTokens: 12, outputTokens: 7 },
) {
  ctx.sellerConn.frames.length = 0;
  ctx.buyerConn.frames.length = 0;
  ctx.sellerManager.reportUsageRequest(buyer.peerId, ctx.sellerMux, {
    requestId,
    ...tokens,
    service: 'gpt-free',
  });
  ctx.buyerManager.trackRequestService(requestId, 'gpt-free');
  await ctx.buyerManager.handleNeedAuth(
    seller.peerId,
    decodeNeedFreeUsageAuth(decodeSentFrame(ctx.sellerConn.frames[0]!).payload),
    ctx.buyerMux,
  );
  const authPayload = decodeFreeUsageAuth(decodeSentFrame(ctx.buyerConn.frames[0]!).payload);
  ctx.sellerManager.handleAuth(buyer.peerId, authPayload, ctx.sellerMux);
  return authPayload;
}

/** Wires a buyer and seller with an acknowledged open, ready for signed usage. */
async function openFreeChannel(
  sellerOverrides: Parameters<typeof sellerConfig>[0] = {},
  buyerOverrides: Parameters<typeof freeUsageConfig>[0] = {},
) {
  const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig(buyerOverrides));
  const sellerManager = new SellerFreeUsageManager(seller, sellerConfig(sellerOverrides));
  const client = installMockClient(sellerManager);
  const sellerConn = makeConn();
  const sellerMux = new PaymentMux(sellerConn.conn as any);
  const buyerConn = makeConn();
  const buyerMux = new PaymentMux(buyerConn.conn as any);
  const openPayload = await prepareOpen(buyerManager);
  await openSellerSession(sellerManager, openPayload, sellerMux);
  buyerManager.handleAck(seller.peerId, { channelId: openPayload.channelId, acceptedSequence: '0' });
  return { buyerManager, sellerManager, client, sellerConn, sellerMux, buyerConn, buyerMux, openPayload };
}

describe('FreeUsage P2P lifecycle', () => {
  it('buyer opens and signs free usage without deposits', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const buyerConn = makeConn();
    const buyerMux = new PaymentMux(buyerConn.conn as any);

    await buyerManager.prepareOpen(sellerPeer(), buyerMux);

    const openFrame = decodeSentFrame(buyerConn.frames[0]!);
    expect(openFrame.type).toBe(MessageType.FreeUsageOpen);
    const openPayload = decodeFreeUsageOpen(openFrame.payload);
    const expectedChannelId = computeFreeUsageChannelId(
      buyer.wallet.address,
      seller.wallet.address,
      openPayload.salt,
    );
    expect(openPayload.channelId).toBe(expectedChannelId);
    expect(verifyTypedData(
      makeFreeUsageDomain(CHAIN_ID, FREE_USAGE_ADDRESS),
      FREE_USAGE_OPEN_TYPES,
      { channelId: openPayload.channelId, deadline: BigInt(openPayload.deadline) },
      openPayload.openSig,
    ).toLowerCase()).toBe(buyer.wallet.address.toLowerCase());

    buyerManager.handleAck(seller.peerId, {
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });
    buyerManager.trackRequestService('req-free-1', 'gpt-free');

    await buyerManager.handleNeedAuth(seller.peerId, {
      channelId: openPayload.channelId,
      requiredSequence: '1',
      currentAcceptedSequence: '0',
      requestId: 'req-free-1',
      inputTokens: '12',
      outputTokens: '7',
    }, buyerMux);

    const authFrame = decodeSentFrame(buyerConn.frames[1]!);
    expect(authFrame.type).toBe(MessageType.FreeUsageAuth);
    const authPayload = decodeFreeUsageAuth(authFrame.payload);
    const expectedMetadata = {
      cumulativeInputTokens: 12n,
      cumulativeOutputTokens: 7n,
      cumulativeRequestCount: 1n,
      services: [{
        serviceId: getServiceMetadataId('gpt-free'),
        cumulativeAmount: 0n,
        cumulativeInputTokens: 12n,
        cumulativeCachedInputTokens: 0n,
        cumulativeOutputTokens: 7n,
        cumulativeRequestCount: 1n,
      }],
    };
    expect(authPayload.metadata).toBe(encodeFreeUsageMetadata(expectedMetadata));
    expect(authPayload.metadataHash).toBe(computeFreeUsageMetadataHash(expectedMetadata));
    expect(verifyTypedData(
      makeFreeUsageDomain(CHAIN_ID, FREE_USAGE_ADDRESS),
      FREE_USAGE_AUTH_TYPES,
      {
        channelId: authPayload.channelId,
        sequence: 1n,
        metadataHash: authPayload.metadataHash,
        deadline: BigInt(authPayload.deadline),
      },
      authPayload.usageSig,
    ).toLowerCase()).toBe(buyer.wallet.address.toLowerCase());
  });

  it('buyer can suppress per-service free usage metadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'free-usage-no-service-meta-'));
    const store = new ChannelStore(dir);
    try {
      const buyerManager = new BuyerFreeUsageManager(
        buyer,
        freeUsageConfig({ disableMetadataV2Services: true }),
        undefined,
        store,
      );
      const buyerConn = makeConn();
      const buyerMux = new PaymentMux(buyerConn.conn as any);

      await buyerManager.prepareOpen(sellerPeer(), buyerMux);
      const openPayload = decodeFreeUsageOpen(decodeSentFrame(buyerConn.frames[0]!).payload);
      buyerManager.handleAck(seller.peerId, {
        channelId: openPayload.channelId,
        acceptedSequence: '0',
      });
      buyerManager.trackRequestService('req-free-private', 'sensitive-free-model');

      await buyerManager.handleNeedAuth(seller.peerId, {
        channelId: openPayload.channelId,
        requiredSequence: '1',
        currentAcceptedSequence: '0',
        requestId: 'req-free-private',
        inputTokens: '12',
        outputTokens: '7',
      }, buyerMux);

      const authPayload = decodeFreeUsageAuth(decodeSentFrame(buyerConn.frames[1]!).payload);
      const expectedMetadata = {
        cumulativeInputTokens: 12n,
        cumulativeOutputTokens: 7n,
        cumulativeRequestCount: 1n,
        services: [],
      };
      expect(authPayload.metadata).toBe(encodeFreeUsageMetadata(expectedMetadata));
      expect(authPayload.metadataHash).toBe(computeFreeUsageMetadataHash(expectedMetadata));
      expect(store.getServiceTotals(openPayload.channelId)).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('buyer waits for free usage open ack and clears unacked sessions on timeout', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const buyerConn = makeConn();
    const buyerMux = new PaymentMux(buyerConn.conn as any);

    await buyerManager.prepareOpen(sellerPeer(), buyerMux);
    const openPayload = decodeFreeUsageOpen(decodeSentFrame(buyerConn.frames[0]!).payload);

    const waitForAck = buyerManager.waitForOpenAck(seller.peerId, 100);
    buyerManager.handleAck(seller.peerId, {
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });
    await expect(waitForAck).resolves.toBeUndefined();

    const timedOutManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const timedOutConn = makeConn();
    const timedOutMux = new PaymentMux(timedOutConn.conn as any);
    await timedOutManager.prepareOpen(sellerPeer(), timedOutMux);

    await expect(timedOutManager.waitForOpenAck(seller.peerId, 1)).rejects.toThrow(/timed out waiting/);
    expect((timedOutManager as any)._sessions.size).toBe(0);
  });

  it('does not wedge buyer state when sending FreeUsageOpen fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'free-usage-open-send-fails-'));
    const store = new ChannelStore(dir);
    try {
      const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig(), undefined, store);
      const failingMux = new PaymentMux({
        send: vi.fn(() => {
          throw new Error('datachannel closed');
        }),
      } as any);

      await expect(buyerManager.prepareOpen(sellerPeer(), failingMux)).rejects.toThrow('datachannel closed');
      expect((buyerManager as any)._sessions.size).toBe(0);
      expect(store.getActiveChannelByPeer(seller.peerId, CHANNEL_ROLE.BUYER, CHANNEL_KIND.FREE)).toBeNull();

      const retryConn = makeConn();
      const retryMux = new PaymentMux(retryConn.conn as any);
      await buyerManager.prepareOpen(sellerPeer(), retryMux);

      expect(decodeSentFrame(retryConn.frames[0]!).type).toBe(MessageType.FreeUsageOpen);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hydrates the newest free usage channel after rotation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'free-usage-rotation-'));
    const store = new ChannelStore(dir);
    try {
      const buyerManager = new BuyerFreeUsageManager(
        buyer,
        { ...freeUsageConfig(), defaultAuthDurationSecs: 20 },
        undefined,
        store,
      );
      const buyerConn = makeConn();
      const buyerMux = new PaymentMux(buyerConn.conn as any);

      await buyerManager.prepareOpen(sellerPeer(), buyerMux);
      const firstOpen = decodeFreeUsageOpen(decodeSentFrame(buyerConn.frames[0]!).payload);
      buyerManager.handleAck(seller.peerId, {
        channelId: firstOpen.channelId,
        acceptedSequence: '0',
      });

      await buyerManager.prepareOpen(sellerPeer(), buyerMux);
      const secondOpen = decodeFreeUsageOpen(decodeSentFrame(buyerConn.frames[1]!).payload);
      buyerManager.handleAck(seller.peerId, {
        channelId: secondOpen.channelId,
        acceptedSequence: '0',
      });

      expect(store.getChannel(firstOpen.channelId)?.status).toBe(CHANNEL_STATUS.GHOST);
      expect(store.getChannel(secondOpen.channelId)?.status).toBe(CHANNEL_STATUS.ACTIVE);

      const restartedManager = new BuyerFreeUsageManager(buyer, freeUsageConfig(), undefined, store);
      expect((restartedManager as any)._sessions.get(seller.peerId).channelId).toBe(secondOpen.channelId);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists free usage accounting in the shared channel store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'free-usage-channel-store-'));
    const store = new ChannelStore(dir);
    try {
      const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig(), undefined, store);
      const buyerConn = makeConn();
      const buyerMux = new PaymentMux(buyerConn.conn as any);

      await buyerManager.prepareOpen(sellerPeer(), buyerMux);
      const openPayload = decodeFreeUsageOpen(decodeSentFrame(buyerConn.frames[0]!).payload);

      await buyerManager.handleNeedAuth(seller.peerId, {
        channelId: openPayload.channelId,
        requiredSequence: '1',
        currentAcceptedSequence: '0',
        requestId: 'req-free-store',
        inputTokens: '12',
        outputTokens: '7',
        service: 'gpt-free',
      }, buyerMux);

      expect(store.getActiveChannelByPeer(seller.peerId, CHANNEL_ROLE.BUYER)).toBeNull();
      const freeChannel = store.getActiveChannelByPeer(seller.peerId, CHANNEL_ROLE.BUYER, CHANNEL_KIND.FREE);
      expect(freeChannel).toMatchObject({
        sessionId: openPayload.channelId,
        channelKind: CHANNEL_KIND.FREE,
        authMax: '0',
        tokensDelivered: '12',
        previousConsumption: '7',
        requestCount: 1,
      });
      expect(freeChannel!.latestMetadata).toBe(decodeFreeUsageAuth(decodeSentFrame(buyerConn.frames[1]!).payload).metadata);

      const serviceTotals = store.getServiceTotals(openPayload.channelId);
      expect(serviceTotals).toEqual([
        expect.objectContaining({
          serviceId: getServiceMetadataId('gpt-free'),
          cumulativeAmount: '0',
          cumulativeInputTokens: '12',
          cumulativeCachedInputTokens: '0',
          cumulativeOutputTokens: '7',
          cumulativeRequestCount: '1',
        }),
      ]);

      const restartedManager = new BuyerFreeUsageManager(buyer, freeUsageConfig(), undefined, store);
      const restartedConn = makeConn();
      const restartedMux = new PaymentMux(restartedConn.conn as any);
      await restartedManager.prepareOpen(sellerPeer(), restartedMux);
      expect(restartedConn.frames).toHaveLength(0);

      restartedManager.trackRequestService('req-free-store-2', 'gpt-free');
      await restartedManager.handleNeedAuth(seller.peerId, {
        channelId: openPayload.channelId,
        requiredSequence: '2',
        currentAcceptedSequence: '1',
        requestId: 'req-free-store-2',
        inputTokens: '3',
        outputTokens: '2',
      }, restartedMux);

      const restartedAuth = decodeFreeUsageAuth(decodeSentFrame(restartedConn.frames[0]!).payload);
      expect(restartedAuth.sequence).toBe('2');
      const updatedFreeChannel = store.getActiveChannelByPeer(seller.peerId, CHANNEL_ROLE.BUYER, CHANNEL_KIND.FREE)!;
      expect(updatedFreeChannel.requestCount).toBe(2);
      expect(updatedFreeChannel.tokensDelivered).toBe('15');
      expect(updatedFreeChannel.previousConsumption).toBe('9');
      expect(store.getServiceTotals(openPayload.channelId)).toEqual([
        expect.objectContaining({
          serviceId: getServiceMetadataId('gpt-free'),
          cumulativeAmount: '0',
          cumulativeInputTokens: '15',
          cumulativeCachedInputTokens: '0',
          cumulativeOutputTokens: '9',
          cumulativeRequestCount: '2',
        }),
      ]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not advance buyer sequence state when sending usage auth fails', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const openPayload = await prepareOpen(buyerManager);
    buyerManager.handleAck(seller.peerId, {
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });
    buyerManager.trackRequestService('req-free-send-fails', 'gpt-free');

    const failingMux = new PaymentMux({
      send: vi.fn(() => {
        throw new Error('datachannel closed');
      }),
    } as any);

    await expect(buyerManager.handleNeedAuth(seller.peerId, {
      channelId: openPayload.channelId,
      requiredSequence: '1',
      currentAcceptedSequence: '0',
      requestId: 'req-free-send-fails',
      inputTokens: '12',
      outputTokens: '7',
    }, failingMux)).rejects.toThrow('datachannel closed');

    const retryConn = makeConn();
    const retryMux = new PaymentMux(retryConn.conn as any);
    await buyerManager.handleNeedAuth(seller.peerId, {
      channelId: openPayload.channelId,
      requiredSequence: '1',
      currentAcceptedSequence: '0',
      requestId: 'req-free-send-fails',
      inputTokens: '12',
      outputTokens: '7',
    }, retryMux);

    const authPayload = decodeFreeUsageAuth(decodeSentFrame(retryConn.frames[0]!).payload);
    expect(authPayload.sequence).toBe('1');
    expect(authPayload.cumulativeInputTokens).toBe('12');
    expect(authPayload.cumulativeOutputTokens).toBe('7');
  });

  it('serializes concurrent buyer free usage auth requests per seller', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const openPayload = await prepareOpen(buyerManager);
    buyerManager.handleAck(seller.peerId, {
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });
    buyerManager.trackRequestService('req-free-concurrent-1', 'gpt-free');
    buyerManager.trackRequestService('req-free-concurrent-2', 'gpt-free');

    const buyerConn = makeConn();
    const buyerMux = new PaymentMux(buyerConn.conn as any);

    await Promise.all([
      buyerManager.handleNeedAuth(seller.peerId, {
        channelId: openPayload.channelId,
        requiredSequence: '1',
        currentAcceptedSequence: '0',
        requestId: 'req-free-concurrent-1',
        inputTokens: '12',
        outputTokens: '7',
      }, buyerMux),
      buyerManager.handleNeedAuth(seller.peerId, {
        channelId: openPayload.channelId,
        requiredSequence: '2',
        currentAcceptedSequence: '0',
        requestId: 'req-free-concurrent-2',
        inputTokens: '7',
        outputTokens: '3',
      }, buyerMux),
    ]);

    const authPayloads = buyerConn.frames
      .map((frame) => decodeFreeUsageAuth(decodeSentFrame(frame).payload))
      .sort((a, b) => Number(BigInt(a.sequence) - BigInt(b.sequence)));
    expect(authPayloads).toHaveLength(2);
    expect(authPayloads[0]).toMatchObject({
      sequence: '1',
      cumulativeInputTokens: '12',
      cumulativeOutputTokens: '7',
    });
    expect(authPayloads[1]).toMatchObject({
      sequence: '2',
      cumulativeInputTokens: '19',
      cumulativeOutputTokens: '10',
    });
    expect(authPayloads[1]!.metadata).toBe(encodeFreeUsageMetadata({
      cumulativeInputTokens: 19n,
      cumulativeOutputTokens: 10n,
      cumulativeRequestCount: 2n,
      services: [{
        serviceId: getServiceMetadataId('gpt-free'),
        cumulativeAmount: 0n,
        cumulativeInputTokens: 19n,
        cumulativeCachedInputTokens: 0n,
        cumulativeOutputTokens: 10n,
        cumulativeRequestCount: 2n,
      }],
    }));
  });

  it('seller verifies open, requests usage auth, and reports the buyer signature', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig({ recordBatchSize: 1 }));
    const client = installMockClient(sellerManager);
    const sellerConn = makeConn();
    const sellerMux = new PaymentMux(sellerConn.conn as any);
    const openPayload = await prepareOpen(buyerManager);

    await openSellerSession(sellerManager, openPayload, sellerMux);

    const openAckFrame = decodeSentFrame(sellerConn.frames[0]!);
    expect(openAckFrame.type).toBe(MessageType.FreeUsageAck);
    expect(decodeFreeUsageAck(openAckFrame.payload)).toEqual({
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });

    buyerManager.handleAck(seller.peerId, {
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });
    buyerManager.trackRequestService('req-free-1', 'gpt-free');
    sellerConn.frames.length = 0;

    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, {
      requestId: 'req-free-1',
      inputTokens: 12,
      outputTokens: 7,
      service: 'gpt-free',
    });

    const needFrame = decodeSentFrame(sellerConn.frames[0]!);
    expect(needFrame.type).toBe(MessageType.NeedFreeUsageAuth);
    const needPayload = decodeNeedFreeUsageAuth(needFrame.payload);
    expect(needPayload).toMatchObject({
      channelId: openPayload.channelId,
      requiredSequence: '1',
      currentAcceptedSequence: '0',
      requestId: 'req-free-1',
      inputTokens: '12',
      outputTokens: '7',
      service: 'gpt-free',
    });

    const buyerConn = makeConn();
    const buyerMux = new PaymentMux(buyerConn.conn as any);
    await buyerManager.handleNeedAuth(seller.peerId, needPayload, buyerMux);
    const authPayload = decodeFreeUsageAuth(decodeSentFrame(buyerConn.frames[0]!).payload);

    sellerConn.frames.length = 0;
    sellerManager.handleAuth(buyer.peerId, authPayload, sellerMux);
    await vi.waitFor(() => {
      expect(client.record).toHaveBeenCalledOnce();
    });

    expect(client.open).toHaveBeenCalledOnce();
    expect(client.open).toHaveBeenCalledWith(
      seller.wallet,
      peerIdToAddress(buyer.peerId),
      openPayload.salt,
      BigInt(openPayload.deadline),
      openPayload.openSig,
    );
    expect(client.open.mock.invocationCallOrder[0]).toBeLessThan(client.record.mock.invocationCallOrder[0]!);
    expect(client.record).toHaveBeenCalledWith(
      seller.wallet,
      openPayload.channelId,
      1n,
      authPayload.metadata,
      BigInt(authPayload.deadline),
      authPayload.usageSig,
    );
    const recordAck = decodeFreeUsageAck(decodeSentFrame(sellerConn.frames[0]!).payload);
    expect(recordAck).toEqual({
      channelId: openPayload.channelId,
      acceptedSequence: '1',
    });
  });

  it('seller batches free usage records after local auth acceptance', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig({
      recordBatchSize: 2,
      recordFlushIntervalMs: 60_000,
    }));
    const client = installMockClient(sellerManager);
    const sellerConn = makeConn();
    const sellerMux = new PaymentMux(sellerConn.conn as any);
    const buyerConn = makeConn();
    const buyerMux = new PaymentMux(buyerConn.conn as any);
    const openPayload = await prepareOpen(buyerManager);

    await openSellerSession(sellerManager, openPayload, sellerMux);
    buyerManager.handleAck(seller.peerId, {
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });
    sellerConn.frames.length = 0;

    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, {
      requestId: 'req-free-batch-1',
      inputTokens: 12,
      outputTokens: 7,
      service: 'gpt-free',
    });
    buyerManager.trackRequestService('req-free-batch-1', 'gpt-free');
    await buyerManager.handleNeedAuth(
      seller.peerId,
      decodeNeedFreeUsageAuth(decodeSentFrame(sellerConn.frames[0]!).payload),
      buyerMux,
    );
    sellerConn.frames.length = 0;
    sellerManager.handleAuth(buyer.peerId, decodeFreeUsageAuth(decodeSentFrame(buyerConn.frames[0]!).payload), sellerMux);
    await flushAsync();

    expect(client.record).not.toHaveBeenCalled();
    expect(decodeFreeUsageAck(decodeSentFrame(sellerConn.frames[0]!).payload)).toEqual({
      channelId: openPayload.channelId,
      acceptedSequence: '1',
    });

    sellerConn.frames.length = 0;
    buyerConn.frames.length = 0;
    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, {
      requestId: 'req-free-batch-2',
      inputTokens: 5,
      outputTokens: 3,
      service: 'gpt-free',
    });
    buyerManager.trackRequestService('req-free-batch-2', 'gpt-free');
    await buyerManager.handleNeedAuth(
      seller.peerId,
      decodeNeedFreeUsageAuth(decodeSentFrame(sellerConn.frames[0]!).payload),
      buyerMux,
    );
    const secondAuth = decodeFreeUsageAuth(decodeSentFrame(buyerConn.frames[0]!).payload);
    sellerManager.handleAuth(buyer.peerId, secondAuth, sellerMux);

    await vi.waitFor(() => {
      expect(client.record).toHaveBeenCalledOnce();
    });
    expect(client.record).toHaveBeenCalledWith(
      seller.wallet,
      openPayload.channelId,
      2n,
      secondAuth.metadata,
      BigInt(secondAuth.deadline),
      secondAuth.usageSig,
    );
  });

  it('seller stops retrying a pending free usage record once the channel has expired', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig({ defaultAuthDurationSecs: 2 }));
      const sellerManager = new SellerFreeUsageManager(seller, sellerConfig({ recordFlushIntervalMs: 60_000 }));
      const client = installMockClient(sellerManager);
      client.record.mockRejectedValue(new Error('execution reverted'));
      const sellerConn = makeConn();
      const sellerMux = new PaymentMux(sellerConn.conn as any);
      const buyerConn = makeConn();
      const buyerMux = new PaymentMux(buyerConn.conn as any);
      const openPayload = await prepareOpen(buyerManager);

      await openSellerSession(sellerManager, openPayload, sellerMux);
      buyerManager.handleAck(seller.peerId, {
        channelId: openPayload.channelId,
        acceptedSequence: '0',
      });
      sellerConn.frames.length = 0;

      sellerManager.reportUsageRequest(buyer.peerId, sellerMux, {
        requestId: 'req-free-expired',
        inputTokens: 12,
        outputTokens: 7,
        service: 'gpt-free',
      });
      buyerManager.trackRequestService('req-free-expired', 'gpt-free');
      await buyerManager.handleNeedAuth(
        seller.peerId,
        decodeNeedFreeUsageAuth(decodeSentFrame(sellerConn.frames[0]!).payload),
        buyerMux,
      );
      sellerManager.handleAuth(buyer.peerId, decodeFreeUsageAuth(decodeSentFrame(buyerConn.frames[0]!).payload), sellerMux);

      // The flush is clamped to the channel deadline: one attempt before it fails and is retried,
      // the retry lands after the deadline and must drop the record instead of rescheduling.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.open).toHaveBeenCalledOnce();
      expect(client.record).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.record).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(client.open).toHaveBeenCalledOnce();
      expect(client.record).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('seller closes the latest pending free usage record on disconnect', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig({
      recordBatchSize: 10,
      recordFlushIntervalMs: 60_000,
    }));
    const client = installMockClient(sellerManager);
    const sellerConn = makeConn();
    const sellerMux = new PaymentMux(sellerConn.conn as any);
    const buyerConn = makeConn();
    const buyerMux = new PaymentMux(buyerConn.conn as any);
    const openPayload = await prepareOpen(buyerManager);

    await openSellerSession(sellerManager, openPayload, sellerMux);
    buyerManager.handleAck(seller.peerId, {
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });
    sellerConn.frames.length = 0;

    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, {
      requestId: 'req-free-close',
      inputTokens: 12,
      outputTokens: 7,
      service: 'gpt-free',
    });
    buyerManager.trackRequestService('req-free-close', 'gpt-free');
    await buyerManager.handleNeedAuth(
      seller.peerId,
      decodeNeedFreeUsageAuth(decodeSentFrame(sellerConn.frames[0]!).payload),
      buyerMux,
    );
    const authPayload = decodeFreeUsageAuth(decodeSentFrame(buyerConn.frames[0]!).payload);
    sellerManager.handleAuth(buyer.peerId, authPayload, sellerMux);
    await flushAsync();

    expect(client.record).not.toHaveBeenCalled();
    sellerManager.onPeerDisconnect(buyer.peerId);

    await vi.waitFor(() => {
      expect(client.close).toHaveBeenCalledOnce();
    });
    expect(client.close).toHaveBeenCalledWith(
      seller.wallet,
      openPayload.channelId,
      1n,
      authPayload.metadata,
      BigInt(authPayload.deadline),
      authPayload.usageSig,
    );
    expect(client.record).not.toHaveBeenCalled();
  });

  it('seller rejects wrong channel, wrong signer, metadata mismatch, and stale sequences', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig({ recordBatchSize: 1 }));
    const client = installMockClient(sellerManager);
    const sellerConn = makeConn();
    const sellerMux = new PaymentMux(sellerConn.conn as any);
    const openPayload = await prepareOpen(buyerManager);

    await openSellerSession(sellerManager, openPayload, sellerMux);
    buyerManager.handleAck(seller.peerId, {
      channelId: openPayload.channelId,
      acceptedSequence: '0',
    });
    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, {
      requestId: 'req-free-1',
      inputTokens: 12,
      outputTokens: 7,
      service: 'gpt-free',
    });
    sellerConn.frames.length = 0;

    const buyerConn = makeConn();
    const buyerMux = new PaymentMux(buyerConn.conn as any);
    buyerManager.trackRequestService('req-free-1', 'gpt-free');
    await buyerManager.handleNeedAuth(seller.peerId, {
      channelId: openPayload.channelId,
      requiredSequence: '1',
      currentAcceptedSequence: '0',
      requestId: 'req-free-1',
      inputTokens: '12',
      outputTokens: '7',
    }, buyerMux);
    const validAuth = decodeFreeUsageAuth(decodeSentFrame(buyerConn.frames[0]!).payload);

    client.record.mockClear();
    sellerConn.frames.length = 0;
    sellerManager.handleAuth(buyer.peerId, {
      ...validAuth,
      channelId: '0x' + '44'.repeat(32),
    }, sellerMux);
    await flushAsync();
    expect(client.record).not.toHaveBeenCalled();
    expect(sellerConn.frames).toHaveLength(0);

    const metadataHashMismatch: FreeUsageAuthPayload = {
      ...validAuth,
      metadataHash: '0x' + '99'.repeat(32),
    };
    sellerManager.handleAuth(buyer.peerId, metadataHashMismatch, sellerMux);
    await flushAsync();
    expect(client.record).not.toHaveBeenCalled();
    expect(sellerConn.frames).toHaveLength(0);

    const metadata = encodeFreeUsageMetadata({
      cumulativeInputTokens: 12n,
      cumulativeOutputTokens: 7n,
      cumulativeRequestCount: 1n,
      services: [{
        serviceId: getServiceMetadataId('gpt-free'),
        cumulativeAmount: 0n,
        cumulativeInputTokens: 12n,
        cumulativeCachedInputTokens: 0n,
        cumulativeOutputTokens: 7n,
        cumulativeRequestCount: 1n,
      }],
    });
    const wrongSignerAuth: FreeUsageAuthPayload = {
      ...validAuth,
      metadata,
      metadataHash: keccak256(metadata),
      usageSig: await signFreeUsageAuth(
        attacker.wallet,
        makeFreeUsageDomain(CHAIN_ID, FREE_USAGE_ADDRESS),
        {
          channelId: openPayload.channelId,
          sequence: 1n,
          metadataHash: keccak256(metadata),
          deadline: BigInt(validAuth.deadline),
        },
      ),
    };
    sellerManager.handleAuth(buyer.peerId, wrongSignerAuth, sellerMux);
    await flushAsync();
    expect(client.record).not.toHaveBeenCalled();
    expect(sellerConn.frames).toHaveLength(0);

    const mismatchedMetadata = encodeFreeUsageMetadata({
      cumulativeInputTokens: 13n,
      cumulativeOutputTokens: 7n,
      cumulativeRequestCount: 1n,
      services: [{
        serviceId: getServiceMetadataId('gpt-free'),
        cumulativeAmount: 0n,
        cumulativeInputTokens: 13n,
        cumulativeCachedInputTokens: 0n,
        cumulativeOutputTokens: 7n,
        cumulativeRequestCount: 1n,
      }],
    });
    const mismatchedTotalsAuth: FreeUsageAuthPayload = {
      ...validAuth,
      cumulativeInputTokens: '13',
      metadata: mismatchedMetadata,
      metadataHash: keccak256(mismatchedMetadata),
      usageSig: await signFreeUsageAuth(
        buyer.wallet,
        makeFreeUsageDomain(CHAIN_ID, FREE_USAGE_ADDRESS),
        {
          channelId: openPayload.channelId,
          sequence: 1n,
          metadataHash: keccak256(mismatchedMetadata),
          deadline: BigInt(validAuth.deadline),
        },
      ),
    };
    sellerManager.handleAuth(buyer.peerId, mismatchedTotalsAuth, sellerMux);
    await flushAsync();
    expect(client.record).not.toHaveBeenCalled();
    expect(sellerConn.frames).toHaveLength(0);

    sellerManager.handleAuth(buyer.peerId, validAuth, sellerMux);
    await vi.waitFor(() => {
      expect(client.record).toHaveBeenCalledOnce();
    });

    client.record.mockClear();
    sellerConn.frames.length = 0;
    sellerManager.handleAuth(buyer.peerId, validAuth, sellerMux);
    await flushAsync();

    expect(client.record).not.toHaveBeenCalled();
    expect(decodeFreeUsageAck(decodeSentFrame(sellerConn.frames[0]!).payload)).toEqual({
      channelId: openPayload.channelId,
      acceptedSequence: '1',
    });
  });

  it('seller rejects FreeUsageOpen with a mismatched channel id or signer', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig());
    const client = installMockClient(sellerManager);
    const sellerConn = makeConn();
    const sellerMux = new PaymentMux(sellerConn.conn as any);
    const openPayload = await prepareOpen(buyerManager);

    sellerManager.handleOpen(buyer.peerId, {
      ...openPayload,
      channelId: '0x' + '55'.repeat(32),
    }, sellerMux);
    await flushAsync();
    expect(client.open).not.toHaveBeenCalled();
    expect(sellerConn.frames).toHaveLength(0);

    const attackerChannelId = computeFreeUsageChannelId(
      attacker.wallet.address,
      seller.wallet.address,
      openPayload.salt,
    );
    const attackerOpenSig = await attacker.wallet.signTypedData(
      makeFreeUsageDomain(CHAIN_ID, FREE_USAGE_ADDRESS),
      FREE_USAGE_OPEN_TYPES,
      { channelId: attackerChannelId, deadline: BigInt(openPayload.deadline) },
    );

    sellerManager.handleOpen(buyer.peerId, {
      ...openPayload,
      openSig: attackerOpenSig,
    }, sellerMux);
    await flushAsync();
    expect(client.open).not.toHaveBeenCalled();
    expect(sellerConn.frames).toHaveLength(0);
  });

  // ethers recovers the buyer from a signature whose `v` is 0 or 1; AntseedFreeUsage's ECDSA reverts on it.
  function withRawRecoveryByte(signature: string): string {
    const bytes = Buffer.from(signature.slice(2), 'hex');
    bytes[64] = bytes[64]! - 27;
    return `0x${bytes.toString('hex')}`;
  }

  it('seller rejects a FreeUsageOpen whose signature has a raw recovery byte', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig());
    installMockClient(sellerManager);
    const sellerConn = makeConn();
    const sellerMux = new PaymentMux(sellerConn.conn as any);
    const openPayload = await prepareOpen(buyerManager);

    sellerManager.handleOpen(buyer.peerId, { ...openPayload, openSig: withRawRecoveryByte(openPayload.openSig) }, sellerMux);
    await flushAsync();

    expect(sellerManager.hasSession(buyer.peerId)).toBe(false);
    expect(sellerConn.frames).toHaveLength(0);
  });

  it('seller rejects a FreeUsageAuth whose signature has a raw recovery byte', async () => {
    const ctx = await openFreeChannel({ recordBatchSize: 1 });
    ctx.sellerConn.frames.length = 0;
    ctx.buyerConn.frames.length = 0;
    ctx.sellerManager.reportUsageRequest(buyer.peerId, ctx.sellerMux, { requestId: 'req-raw-v', inputTokens: 12, outputTokens: 7, service: 'gpt-free' });
    ctx.buyerManager.trackRequestService('req-raw-v', 'gpt-free');
    await ctx.buyerManager.handleNeedAuth(seller.peerId, decodeNeedFreeUsageAuth(decodeSentFrame(ctx.sellerConn.frames[0]!).payload), ctx.buyerMux);
    const authPayload = decodeFreeUsageAuth(decodeSentFrame(ctx.buyerConn.frames[0]!).payload);
    ctx.sellerConn.frames.length = 0;

    ctx.sellerManager.handleAuth(buyer.peerId, { ...authPayload, usageSig: withRawRecoveryByte(authPayload.usageSig) }, ctx.sellerMux);
    await flushAsync();
    expect(ctx.client.record).not.toHaveBeenCalled();
    expect(ctx.sellerConn.frames).toHaveLength(0);

    // The contract-form signature is recorded.
    ctx.sellerManager.handleAuth(buyer.peerId, authPayload, ctx.sellerMux);
    await vi.waitFor(() => {
      expect(ctx.client.record).toHaveBeenCalledOnce();
    });
  });

  it('seller sends no transaction for free usage opens that are never followed by usage', async () => {
    // Opens consume no quota, so a stream of fresh keys must cost the seller no gas.
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig({ recordBatchSize: 1 }));
    const client = installMockClient(sellerManager);
    const sellerConn = makeConn();
    const sellerMux = new PaymentMux(sellerConn.conn as any);
    const freshBuyers = Array.from({ length: 20 }, (_, i) =>
      identityFromPrivateKeyHex((i + 1).toString(16).padStart(2, '0').repeat(32)),
    ).filter((identity) => identity.peerId !== seller.peerId);

    for (const freshBuyer of freshBuyers) {
      const openPayload = await prepareOpen(new BuyerFreeUsageManager(freshBuyer, freeUsageConfig()));
      sellerManager.handleOpen(freshBuyer.peerId, openPayload, sellerMux);
    }
    await vi.waitFor(() => {
      expect(sellerConn.frames).toHaveLength(freshBuyers.length);
    });
    for (const freshBuyer of freshBuyers) sellerManager.onPeerDisconnect(freshBuyer.peerId);
    await flushAsync();

    expect(client.open).not.toHaveBeenCalled();
    expect(client.record).not.toHaveBeenCalled();
    expect(client.close).not.toHaveBeenCalled();
  });

  it('seller sends no transaction for free requests that failed, then records them with the first served one', async () => {
    // A free request that failed is still signed; opening a channel for it costs gas for nothing.
    const ctx = await openFreeChannel({ recordBatchSize: 1 });
    const failed = { inputTokens: 0, outputTokens: 0, failed: true };
    await submitSignedUsage(ctx, 'req-failed-1', failed);
    await submitSignedUsage(ctx, 'req-failed-2', failed);
    await flushAsync();

    expect(ctx.client.open).not.toHaveBeenCalled();
    expect(ctx.client.record).not.toHaveBeenCalled();

    const auth = await submitSignedUsage(ctx, 'req-served');
    await vi.waitFor(() => {
      expect(ctx.client.record).toHaveBeenCalledOnce();
    });
    expect(ctx.client.open).toHaveBeenCalledOnce();
    expect(ctx.client.record).toHaveBeenCalledWith(
      seller.wallet,
      ctx.openPayload.channelId,
      3n,
      auth.metadata,
      BigInt(auth.deadline),
      auth.usageSig,
    );

    // Once the channel is on-chain, every later record goes through as before.
    await submitSignedUsage(ctx, 'req-failed-3', failed);
    await vi.waitFor(() => {
      expect(ctx.client.record).toHaveBeenCalledTimes(2);
    });
  });

  it('seller sends no close for a disconnected buyer whose free requests all failed', async () => {
    const ctx = await openFreeChannel({ recordBatchSize: 10, recordFlushIntervalMs: 60_000 });
    await submitSignedUsage(ctx, 'req-failed', { inputTokens: 0, outputTokens: 0, failed: true });
    await flushAsync();
    ctx.sellerManager.onPeerDisconnect(buyer.peerId);
    await flushAsync();
    await flushAsync();

    expect(ctx.client.open).not.toHaveBeenCalled();
    expect(ctx.client.record).not.toHaveBeenCalled();
    expect(ctx.client.close).not.toHaveBeenCalled();
  });

  it('seller still opens and closes for a served free request that reported no tokens', async () => {
    const ctx = await openFreeChannel({ recordBatchSize: 10, recordFlushIntervalMs: 60_000 });
    const auth = await submitSignedUsage(ctx, 'req-served-no-usage', { inputTokens: 0, outputTokens: 0 });
    await flushAsync();
    ctx.sellerManager.onPeerDisconnect(buyer.peerId);

    await vi.waitFor(() => {
      expect(ctx.client.close).toHaveBeenCalledOnce();
    });
    expect(ctx.client.open).toHaveBeenCalledOnce();
    expect(ctx.client.close).toHaveBeenCalledWith(
      seller.wallet,
      ctx.openPayload.channelId,
      1n,
      auth.metadata,
      BigInt(auth.deadline),
      auth.usageSig,
    );
  });

  it('seller retries a failed on-chain open with the next record flush, logging no RPC URL', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      debug.warn.mockClear();
      const ctx = await openFreeChannel({ recordBatchSize: 1 });
      const { client, sellerManager } = ctx;
      client.open.mockRejectedValueOnce(new Error('server response 500 (requestUrl="https://private-fallback.example.test/v2/example-key")'));

      await submitSignedUsage(ctx, 'req-free-retry-1');

      await vi.waitFor(() => {
        expect(client.open).toHaveBeenCalledOnce();
        expect(debug.warn).toHaveBeenCalledWith(expect.stringContaining('Deferred record failed'));
      });
      expect(client.record).not.toHaveBeenCalled();
      expect(sellerManager.hasSession(buyer.peerId)).toBe(true);
      const logged = debug.warn.mock.calls.map(([line]) => String(line)).join('\n');
      expect(logged).not.toContain('private-fallback');
      expect(logged).not.toContain('example-key');

      await vi.advanceTimersByTimeAsync(16 * 60_000);
      await vi.waitFor(() => {
        expect(client.open).toHaveBeenCalledTimes(2);
        expect(client.record).toHaveBeenCalledOnce();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('seller retries the first open and close after a disconnect until the usage is recorded', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const ctx = await openFreeChannel({ recordBatchSize: 16 });
      const { client, sellerManager, openPayload } = ctx;
      client.open.mockRejectedValueOnce(new Error('temporary RPC failure'));

      const authPayload = await submitSignedUsage(ctx, 'req-free-disconnect-1');
      await flushAsync();
      expect(client.open).not.toHaveBeenCalled();

      // The buyer leaves before the batch flushes, and the first open fails.
      sellerManager.onPeerDisconnect(buyer.peerId);
      await vi.waitFor(() => {
        expect(client.open).toHaveBeenCalledOnce();
      });
      await flushAsync();
      expect(client.close).not.toHaveBeenCalled();
      expect(sellerManager.hasSession(buyer.peerId)).toBe(false);
      expect((sellerManager as any)._closingSessions.size).toBe(1);

      await vi.advanceTimersByTimeAsync(16 * 60_000);
      await vi.waitFor(() => {
        expect(client.open).toHaveBeenCalledTimes(2);
        expect(client.close).toHaveBeenCalledOnce();
      });
      expect(client.close).toHaveBeenCalledWith(
        seller.wallet,
        openPayload.channelId,
        1n,
        authPayload.metadata,
        BigInt(authPayload.deadline),
        authPayload.usageSig,
      );
      expect((sellerManager as any)._closingSessions.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('seller closes with usage accepted while the first open was confirming', async () => {
    const ctx = await openFreeChannel({ recordBatchSize: 1 });
    const { client, sellerManager, openPayload } = ctx;
    let confirmOpen!: () => void;
    client.open.mockImplementationOnce(() => new Promise<string>((resolve) => {
      confirmOpen = () => resolve('0xopen');
    }));

    await submitSignedUsage(ctx, 'req-free-during-open-1');
    await vi.waitFor(() => {
      expect(client.open).toHaveBeenCalledOnce();
    });
    // A second request is signed and accepted while the open is still confirming,
    // then the buyer disconnects.
    const latest = await submitSignedUsage(ctx, 'req-free-during-open-2');
    await flushAsync();
    sellerManager.onPeerDisconnect(buyer.peerId);
    confirmOpen();

    await vi.waitFor(() => {
      expect(client.close).toHaveBeenCalledOnce();
    });
    expect(client.record).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledWith(
      seller.wallet,
      openPayload.channelId,
      2n,
      latest.metadata,
      BigInt(latest.deadline),
      latest.usageSig,
    );
    await flushAsync();
    expect((sellerManager as any)._closingSessions.size).toBe(0);
  });

  it('seller opens and records at once for a channel with a short deadline', async () => {
    const ctx = await openFreeChannel({ recordBatchSize: 16 }, { defaultAuthDurationSecs: 90 });
    const { client } = ctx;

    await submitSignedUsage(ctx, 'req-free-short-1');

    await vi.waitFor(() => {
      expect(client.open).toHaveBeenCalledOnce();
      expect(client.record).toHaveBeenCalledOnce();
    }, { timeout: 3_000 });
    expect(client.open.mock.invocationCallOrder[0]!).toBeLessThan(client.record.mock.invocationCallOrder[0]!);
  });

  it('seller sends nothing more after stopping, even when the final close fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const ctx = await openFreeChannel({ recordBatchSize: 16 });
      const { client, sellerManager } = ctx;
      client.close.mockRejectedValue(new Error('temporary RPC failure'));

      await submitSignedUsage(ctx, 'req-free-stop-1');
      await flushAsync();
      sellerManager.onPeerDisconnect(buyer.peerId);
      await sellerManager.stop();
      const writes = client.open.mock.calls.length + client.close.mock.calls.length + client.record.mock.calls.length;
      expect(client.close).toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(client.open.mock.calls.length + client.close.mock.calls.length + client.record.mock.calls.length).toBe(writes);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans up free usage sessions on peer disconnect', async () => {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig());
    installMockClient(sellerManager);
    const sellerConn = makeConn();
    const sellerMux = new PaymentMux(sellerConn.conn as any);
    const openPayload = await prepareOpen(buyerManager);

    await openSellerSession(sellerManager, openPayload, sellerMux);
    expect((buyerManager as any)._sessions.size).toBe(1);
    expect((sellerManager as any)._sessions.size).toBe(1);
    expect((sellerManager as any)._buyerLocks.size).toBe(1);

    buyerManager.onPeerDisconnect(seller.peerId);
    sellerManager.onPeerDisconnect(buyer.peerId);

    expect((buyerManager as any)._sessions.size).toBe(0);
    expect((sellerManager as any)._sessions.size).toBe(0);
    expect((sellerManager as any)._buyerLocks.size).toBe(0);
  });
});

describe('free usage while the seller stops', () => {
  /** A seller whose buyer signs `signAfterMs` after it is asked (null: never), and whose last free answers end during the drain. */
  async function stoppingSeller(options: { signAfterMs: number | null; answers?: number; connected?: () => boolean; realClient?: boolean }) {
    const buyerManager = new BuyerFreeUsageManager(buyer, freeUsageConfig());
    const sellerManager = new SellerFreeUsageManager(seller, sellerConfig());
    // The real one is only watched: see stubWalletRpc.
    const client = options.realClient ? Object.assign(sellerManager.client, { open: vi.fn(sellerManager.client.open) }) as unknown as ReturnType<typeof installMockClient> : installMockClient(sellerManager);
    const buyerMux = new PaymentMux({ send: (frame: Uint8Array) => {
      const auth = decodeFreeUsageAuth(decodeSentFrame(frame).payload);
      setTimeout(() => sellerManager.handleAuth(buyer.peerId, auth, sellerMux), options.signAfterMs!);
    } } as any);
    /** The sequences the seller acknowledged; 0 is the open. */
    const acked: string[] = [];
    const sellerMux = new PaymentMux({ send: (frame: Uint8Array) => {
      const message = decodeSentFrame(frame);
      if (message.type === MessageType.FreeUsageAck) acked.push(decodeFreeUsageAck(message.payload).acceptedSequence!);
      if (message.type !== MessageType.NeedFreeUsageAuth || options.signAfterMs === null) return;
      void buyerManager.handleNeedAuth(seller.peerId, decodeNeedFreeUsageAuth(message.payload), buyerMux);
    } } as any);
    const open = await prepareOpen(buyerManager);
    await openSellerSession(sellerManager, open, sellerMux);
    buyerManager.handleAck(seller.peerId, { channelId: open.channelId, acceptedSequence: '0' });

    const node = new AntseedNode({ role: 'seller' });
    const connected = options.connected ?? (() => true);
    Object.assign(node, {
      _started: true,
      _sellerFreeUsageManager: sellerManager,
      _sellerHandler: {
        drain: async () => {
          for (let i = 0; i < (options.answers ?? 1); i += 1) sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
          return true;
        },
        clearMetadataRefreshTimer: () => {},
      },
      _connectionManager: {
        connections: new Map(),
        getConnection: () => ({ state: connected() ? ConnectionState.Open : ConnectionState.Closed }),
        closeAll: () => {},
      },
    });
    const sequences = (write: { mock: { calls: unknown[][] } }) => write.mock.calls.map((call) => call[2]);
    return { node, client, sellerManager, sellerMux, acked, recorded: () => sequences(client.record), closed: () => sequences(client.close) };
  }

  /** The same, with 17 answers signed before the stop: the first 16 fill a batch, so record 16 is being mined while 17 waits. */
  async function stoppingWhileRecording() {
    const state = await stoppingSeller({ signAfterMs: 0, answers: 0 });
    const mined = new Map<bigint, () => void>();
    state.client.record.mockImplementation(((...args: unknown[]) => new Promise<string>((resolve) => { mined.set(args[2] as bigint, () => resolve('0xrecord')); })) as any);
    for (let i = 0; i < 17; i += 1) state.sellerManager.reportUsageRequest(buyer.peerId, state.sellerMux, { inputTokens: 12, outputTokens: 7 });
    await vi.waitFor(() => expect([...(state.sellerManager as any)._sessions.values()][0].acceptedSequence).toBe(17n));
    expect(state.recorded()).toEqual([16n]);
    return { ...state, mine: (sequence: bigint) => mined.get(sequence)!() };
  }

  it('records a free answer that ended during the stop, once its signature is back', async () => {
    const { node, client, recorded } = await stoppingSeller({ signAfterMs: 50 });
    await node.stop();
    expect(client.open).toHaveBeenCalledOnce();
    expect(recorded()).toEqual([1n]);
  });

  it.each(['stay', 'leave after 1 s'])('records a good part of the usage when more new buyers are waiting than fit in the stop, and they %s', async (buyers) => {
    const { node, client, sellerManager, sellerMux } = await stoppingSeller({ signAfterMs: 0, answers: 0 });
    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
    const sessions = (sellerManager as any)._sessions as Map<string, any>;
    const signed = sessions.get(buyer.peerId);
    await vi.waitFor(() => expect(signed.pendingRecord).not.toBeNull());
    (sellerManager as any)._clearFlushTimer(signed);
    sessions.clear();
    for (let i = 0; i < 60; i += 1) sessions.set(`buyer-${i}`, { ...signed, channelId: `0x${i.toString(16).padStart(64, '0')}` });

    vi.useFakeTimers();
    try {
      // As the real client: one wallet sends a transaction every 500 ms, and each is mined 2 s later.
      const sent = { open: 0, record: 0, close: 0 };
      let wallet = Promise.resolve();
      const write = (kind: keyof typeof sent) => async () => {
        wallet = wallet.then(() => new Promise<void>((resolve) => { setTimeout(resolve, 500); })).then(() => { sent[kind] += 1; });
        await wallet;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        return '0x';
      };
      client.open.mockImplementation(write('open'));
      client.record.mockImplementation(write('record'));
      client.close.mockImplementation(write('close'));
      const asked = () => client.open.mock.calls.length + client.record.mock.calls.length + client.close.mock.calls.length;
      const stopping = node.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      if (buyers !== 'stay') for (const peerId of [...sessions.keys()]) sellerManager.onPeerDisconnect(peerId);
      await vi.advanceTimersByTimeAsync(29_000);
      await stopping;
      expect(sent.record + sent.close).toBeGreaterThanOrEqual(20);
      const askedInTime = asked();
      expect(askedInTime - sent.open - sent.record - sent.close).toBeLessThanOrEqual(12);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(asked()).toBe(askedInTime);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['stays', 'then leaves'])('acknowledges no signature that comes after its turn in the last flush, when its buyer %s', async (buyerThen) => {
    const { node, client, sellerManager, sellerMux, acked, recorded, closed } = await stoppingSeller({ signAfterMs: 0, answers: 0 });
    const answer = () => sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
    const sessions = (sellerManager as any)._sessions as Map<string, any>;
    const session = sessions.get(buyer.peerId);
    answer();
    await vi.waitFor(() => expect(session.pendingRecord).not.toBeNull());
    // Another buyer's record keeps the stop going.
    let mined!: () => void;
    const other = `0x${'ab'.repeat(32)}`;
    sessions.set('other', { ...session, channelId: other, flushTimer: null });
    client.record.mockImplementation(((...args: unknown[]) => args[1] === other ? new Promise<string>((resolve) => { mined = () => resolve('0x'); }) : Promise.resolve('0x')) as any);

    const stopping = node.stop();
    await vi.waitFor(() => expect(session.openedOnChain && session.pendingRecord === null && mined !== undefined).toBe(true));
    const signed = vi.spyOn(sellerManager, 'handleAuth');
    answer();
    await vi.waitFor(() => expect(signed).toHaveBeenCalledOnce());
    await flushAsync();
    if (buyerThen === 'then leaves') sellerManager.onPeerDisconnect(buyer.peerId);
    await flushAsync();
    mined();
    await stopping;
    expect(recorded().sort()).toEqual([1n, 1n]);
    expect(closed()).toEqual([]);
    expect(acked).toEqual(['0', '1']);
  });

  it.each([
    ['open', []], ['record', ['open']], ['close', ['open']],
  ] as const)('sends no %s that still waits for its gas estimate when the time for the last flush is over', async (held, sentBefore) => {
    const { sellerManager, sellerMux } = await stoppingSeller({ signAfterMs: 0, answers: 0, realClient: true });
    const selectors = {
      open: id('open(address,bytes32,uint256,bytes)').slice(0, 10),
      record: id('record(bytes32,uint256,bytes,uint256,bytes)').slice(0, 10),
      close: id('close(bytes32,uint256,bytes,uint256,bytes)').slice(0, 10),
    };
    let release: (() => void) | undefined;
    const sent = stubWalletRpc(sellerManager.client, async (method, params) => {
      if (method === 'eth_estimateGas' && params[0].data.startsWith(selectors[held])) await new Promise<void>((resolve) => { release = resolve; });
    });
    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
    await vi.waitFor(() => expect([...(sellerManager as any)._sessions.values()][0].pendingRecord).not.toBeNull());
    if (held === 'close') sellerManager.onPeerDisconnect(buyer.peerId);

    const stopping = sellerManager.stop(500);
    await vi.waitFor(() => expect(release).toBeDefined());
    await stopping;
    release!();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent.map((tx) => tx.data.slice(0, 10))).toEqual(sentBefore.map((write) => selectors[write]));
  });

  it('makes no chain read after the time for the last flush is over, once the send that was running fails', async () => {
    const { sellerManager, sellerMux } = await stoppingSeller({ signAfterMs: 0, answers: 0, realClient: true });
    let release: (() => void) | undefined;
    const calls: string[] = [];
    stubWalletRpc(sellerManager.client, async (method) => {
      calls.push(method);
      if (method === 'eth_estimateGas') await new Promise<void>((resolve) => { release = resolve; });
    });
    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
    await vi.waitFor(() => expect([...(sellerManager as any)._sessions.values()][0].pendingRecord).not.toBeNull());
    const stopping = sellerManager.stop(300);
    await vi.waitFor(() => expect(release).toBeDefined());
    await stopping;
    release!();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).not.toContain('eth_call');
    expect(calls).not.toContain('eth_sendRawTransaction');
  });

  it('neither waits for nor speeds up a transaction that is not mined when the time for the last flush is over', async () => {
    const { sellerManager, sellerMux } = await stoppingSeller({ signAfterMs: 0, answers: 0, realClient: true });
    const sent = stubWalletRpc(sellerManager.client, () => {});
    const readReceipt = vi.mocked((sellerManager.client.provider as any).getTransactionReceipt).mockResolvedValue(null);
    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
    await vi.waitFor(() => expect([...(sellerManager as any)._sessions.values()][0].pendingRecord).not.toBeNull());
    vi.useFakeTimers();
    try {
      const stopping = sellerManager.stop(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await stopping;
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      const reads = readReceipt.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(130_000);
      expect(readReceipt).toHaveBeenCalledTimes(reads);
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps usage as not recorded when the time runs out just before its close is sent', async () => {
    const { sellerManager, sellerMux, client } = await stoppingSeller({ signAfterMs: 0, answers: 0 });
    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
    const session = [...(sellerManager as any)._sessions.values()][0];
    await vi.waitFor(() => expect(session.pendingRecord).not.toBeNull());
    session.closeRequested = true;
    const deadline = Date.now() + 60_000;
    (sellerManager as any)._flushDeadline = deadline;
    // The first check after the open is in time, the next one is not.
    const clock: number[] = [];
    client.open.mockImplementation(async () => { clock.push(deadline - 1, deadline); return '0xopen'; });
    const now = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.shift() ?? now());
    try {
      await (sellerManager as any)._flushPendingRecord(buyer.peerId, session);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
    expect(client.close).not.toHaveBeenCalled();
    expect(session.pendingRecord).not.toBeNull();
  });

  it('leaves no timer behind when a receipt read that was running ends after the stop', async () => {
    const { sellerManager, sellerMux } = await stoppingSeller({ signAfterMs: 0, answers: 0, realClient: true });
    stubWalletRpc(sellerManager.client, () => {});
    let answer: ((receipt: null) => void) | undefined;
    vi.mocked((sellerManager.client.provider as any).getTransactionReceipt).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
    await vi.waitFor(() => expect([...(sellerManager as any)._sessions.values()][0].pendingRecord).not.toBeNull());
    vi.useFakeTimers();
    try {
      const stopping = sellerManager.stop(300);
      await vi.advanceTimersByTimeAsync(300);
      await stopping;
      expect(answer).toBeDefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      answer!(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('joins the first stop when it is asked to stop again, without giving it more time', async () => {
    const { sellerManager } = await stoppingWhileRecording();
    const first = sellerManager.stop(50);
    const startedAt = Date.now();
    await sellerManager.stop(60_000);
    await first;
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('starts no record when the open before it is mined only after the stop is over', async () => {
    const { node, client, recorded } = await stoppingSeller({ signAfterMs: 0 });
    let mined!: () => void;
    client.open.mockImplementation(() => new Promise<string>((resolve) => { mined = () => resolve('0xopen'); }));
    debug.warn.mockClear();
    vi.useFakeTimers();
    try {
      let stopped = false;
      const stopping = node.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(stopped).toBe(true);
      await stopping;
      mined();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
    } finally {
      vi.useRealTimers();
    }
    expect(client.open).toHaveBeenCalledOnce();
    expect(recorded()).toEqual([]);
    expect(client.close).not.toHaveBeenCalled();
    expect(debug.warn.mock.calls.filter(([line]) => /not recorded.*sequence=1$/.test(String(line)))).toHaveLength(1);
  });

  it('records a signature that arrives while an earlier one is still being recorded, and waits for it', async () => {
    const { node, client, recorded } = await stoppingSeller({ signAfterMs: 20, answers: 17 });
    let mined = 0;
    client.record.mockImplementation(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); mined += 1; return '0xrecord'; });
    await node.stop();
    expect(recorded()).toEqual([16n, 17n]);
    expect(mined).toBe(2);
  });

  it.each([
    ['60 s', undefined, true, 30_000],
    ['no', 0, true, 10_000],
    ['60 s, and the running record is mined only after the stop', undefined, false, 30_000],
  ])('stops in time when a record is never mined, and starts none after that (%s drain)', async (_what, shutdownDrainTimeoutMs, minedInTime, flushMs) => {
    const { node, client, recorded, mine } = await stoppingWhileRecording();
    (node as any)._config.shutdownDrainTimeoutMs = shutdownDrainTimeoutMs;
    debug.warn.mockClear();
    vi.useFakeTimers();
    try {
      let stopped = false;
      const stopping = node.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(1_000);
      if (minedInTime) mine(16n);
      await vi.advanceTimersByTimeAsync(flushMs - 2_000);
      expect(stopped).toBe(false);
      expect(recorded()).toEqual(minedInTime ? [16n, 17n] : [16n]);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(stopped).toBe(true);
      await stopping;
      expect(debug.warn.mock.calls.filter(([line]) => /not recorded.*sequence=17/.test(String(line)))).toHaveLength(1);
      if (!minedInTime) mine(16n);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(recorded()).toEqual(minedInTime ? [16n, 17n] : [16n]);
      expect(client.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a flush without a time limit, on a seller that keeps running, waits for its record and leaves later ones alone', async () => {
    const { sellerManager, sellerMux, recorded, closed, mine } = await stoppingWhileRecording();
    let flushed = false;
    const flushing = sellerManager.flushAllPendingRecords().then(() => { flushed = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(flushed).toBe(false);
    mine(16n);
    await vi.waitFor(() => expect(recorded()).toEqual([16n, 17n]));
    expect(flushed).toBe(false);
    mine(17n);
    await flushing;

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
    try {
      for (let i = 0; i < 17; i += 1) sellerManager.reportUsageRequest(buyer.peerId, sellerMux, { inputTokens: 12, outputTokens: 7 });
      await vi.waitFor(() => expect([...(sellerManager as any)._sessions.values()][0].acceptedSequence).toBe(34n));
      expect(recorded()).toEqual([16n, 17n, 33n]);
      sellerManager.onPeerDisconnect(buyer.peerId);
      mine(33n);
      await vi.waitFor(() => expect(closed()).toEqual([34n]));
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes at the latest signature when the buyer leaves while an earlier one is being recorded', async () => {
    const { node, sellerManager, recorded, closed, mine } = await stoppingWhileRecording();
    const stopping = node.stop();
    await flushAsync();
    sellerManager.onPeerDisconnect(buyer.peerId);
    mine(16n);
    await stopping;
    expect(recorded()).toEqual([16n]);
    expect(closed()).toEqual([17n]);
    expect((sellerManager as any)._sessions.size).toBe(0);
  });

  it('waits at most 5 s for a buyer that never signs, in the same time as the final paid signatures', async () => {
    const { node, client, recorded } = await stoppingSeller({ signAfterMs: null });
    Object.assign(node, { _sellerPaymentManager: {
      beginDrain() {}, markConnectionsClosed() {}, waitForRunningTopUps: async () => true, waitForUnusedOneOffCloses: async () => true, stopChannelEndedCalls: async () => {}, stopWaiting() {},
      drainPendingPayments: () => new Promise((resolve) => setTimeout(resolve, 5_000)),
    } });
    vi.useFakeTimers();
    try {
      let stopped = false;
      const stopping = node.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(4_900);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(stopped).toBe(true);
      await stopping;
    } finally {
      vi.useRealTimers();
    }
    expect(client.open).not.toHaveBeenCalled();
    expect(recorded()).toEqual([]);
  });

  it.each(['before the wait', 'during the wait'])('does not wait for a buyer that left %s', async (when) => {
    let connected = when === 'during the wait';
    const { node } = await stoppingSeller({ signAfterMs: null, connected: () => connected });
    vi.useFakeTimers();
    try {
      let stopped = false;
      const stopping = node.stop().then(() => { stopped = true; });
      if (connected) {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(stopped).toBe(false);
        connected = false;
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(stopped).toBe(true);
      await stopping;
    } finally {
      vi.useRealTimers();
    }
  });
});
