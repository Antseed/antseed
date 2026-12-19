import { afterEach, describe, expect, it, vi } from 'vitest';
import { indexedDB } from 'fake-indexeddb';
import { Wallet } from 'ethers';
import {
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  ConnectionState,
  type PeerMetadata,
} from '@antseed/protocol';
import { CHANNEL_ROLE, CHANNEL_STATUS } from '@antseed/buyer-core';
import { AntseedWebClient, SellerSession, sellerSummaryFromMetadata } from './client.js';
import { SellerConnection } from './connection.js';
import { MemoryChannelStore } from './channel-store.js';
import {
  BuyerAlreadyActiveError,
  type WebLockLike,
  type WebLockManagerLike,
} from './tab-lock.js';

afterEach(() => vi.restoreAllMocks());

describe('AntseedWebClient.create', () => {
  it('fails a second tab closed and permits takeover after close', async () => {
    const locks = new FakeLockManager();
    const wallet = Wallet.createRandom();
    const databaseName = `antseed-client-${crypto.randomUUID()}`;
    const options = {
      relayUrl: 'http://relay.invalid',
      wallet,
      payment: { rpcUrl: '' },
      persistence: { databaseName, indexedDB, locks },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    };

    const first = await AntseedWebClient.create(options);
    await expect(AntseedWebClient.create(options)).rejects.toBeInstanceOf(
      BuyerAlreadyActiveError,
    );
    await first.close();

    const successor = await AntseedWebClient.create(options);
    expect(successor.peerId).toBe(wallet.address.slice(2).toLowerCase());
    await successor.close();
    await deleteDatabase(databaseName);
  });

  it('single-flights concurrent connection attempts to one seller', async () => {
    const connection = {
      isOpen: true,
      state: ConnectionState.Open,
      send: vi.fn(),
      close: vi.fn(),
      on: vi.fn().mockReturnThis(),
      off: vi.fn().mockReturnThis(),
      onFrame: () => {},
      onClose: () => {},
    } as unknown as SellerConnection;
    const connect = vi.spyOn(SellerConnection, 'connect').mockResolvedValue(connection);
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: Wallet.createRandom(),
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const peerId = '77'.repeat(20);

    const [first, second] = await Promise.all([
      client.connect(peerId),
      client.connect(peerId),
    ]);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(first.peer.peerId).toBe(second.peer.peerId);
    await client.close();
  });

  it('returns static sellers while ignoring a stale DHT snapshot', async () => {
    const staticPeerId = '66'.repeat(20);
    const stalePeerId = '55'.repeat(20);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      peers: [{
        peerId: stalePeerId,
        version: 12,
        region: 'global',
        timestamp: Date.now() - 60_000,
        signature: '0xsig',
        capabilities: [],
        providers: [],
      }],
      static: [{ peerId: staticPeerId, host: 'static.example', port: 8917 }],
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
    }), { status: 200 }));
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: Wallet.createRandom(),
      payment: { rpcUrl: '' },
      maxSellerSnapshotAgeMs: 1_000,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });

    await expect(client.sellers()).resolves.toEqual([{
      peerId: staticPeerId,
      providers: [],
      publicAddress: 'static.example:8917',
    }]);
    await client.close();
  });

  it('replaces the payment mux when reconnecting a stale transport', async () => {
    const oldConnection = mockConnection(true);
    const newConnection = mockConnection(true);
    vi.spyOn(SellerConnection, 'connect')
      .mockResolvedValueOnce(oldConnection.connection)
      .mockResolvedValueOnce(newConnection.connection);
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: Wallet.createRandom(),
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const peerId = '79'.repeat(20);

    await client.connect(peerId);
    const firstMux = client.negotiator.getPaymentMux(peerId);
    oldConnection.state.isOpen = false;
    await client.connect(peerId);

    expect(oldConnection.state.close).toHaveBeenCalledOnce();
    expect(client.negotiator.getPaymentMux(peerId)).not.toBe(firstMux);
    await client.close();
  });

  it('recovers a pending reserve before the first browser request is sent', async () => {
    const connection = {
      isOpen: true,
      state: ConnectionState.Open,
      send: vi.fn(),
      close: vi.fn(),
      on: vi.fn().mockReturnThis(),
      off: vi.fn().mockReturnThis(),
      onFrame: () => {},
      onClose: () => {},
    } as unknown as SellerConnection;
    vi.spyOn(SellerConnection, 'connect').mockResolvedValue(connection);
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: Wallet.createRandom(),
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const peerId = '78'.repeat(20);
    const recoveryError = new Error('pending reserve reconciliation failed');
    const recover = vi.spyOn(client.negotiator, 'recoverPendingReserveBeforeRequest')
      .mockRejectedValue(recoveryError);

    await expect(client.sendRequest({ peerId }, {
      requestId: 'recover-before-request',
      method: 'POST',
      path: '/v1/messages',
      headers: {},
      body: new Uint8Array(),
    })).rejects.toBe(recoveryError);

    expect(recover).toHaveBeenCalledWith(
      expect.objectContaining({ peerId }),
      connection,
    );
    expect(connection.send).not.toHaveBeenCalled();
    await client.close();
  });

  it('closes a transport that finishes opening after the client closes', async () => {
    const connection = {
      isOpen: true,
      state: ConnectionState.Open,
      send: vi.fn(),
      close: vi.fn(),
      on: vi.fn().mockReturnThis(),
      off: vi.fn().mockReturnThis(),
      onFrame: () => {},
      onClose: () => {},
    } as unknown as SellerConnection;
    let resolveConnect!: (value: SellerConnection) => void;
    vi.spyOn(SellerConnection, 'connect').mockReturnValue(new Promise((resolve) => {
      resolveConnect = resolve;
    }));
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: Wallet.createRandom(),
      payment: { rpcUrl: '' },
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });

    const opening = client.connect('88'.repeat(20));
    const rejected = expect(opening).rejects.toThrow('AntseedWebClient is closed');
    await client.close();
    resolveConnect(connection);
    await rejected;
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it('drains in-flight payment authorization before cleanup and storage close', async () => {
    const store = new MemoryChannelStore();
    const flush = vi.spyOn(store, 'flush');
    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet: Wallet.createRandom(),
      payment: { rpcUrl: '' },
      channelStore: store,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const drain = vi.spyOn(client.negotiator, 'drainPendingNeedAuth')
      .mockReturnValue(drainGate);
    const cleanup = vi.spyOn(client.negotiator, 'cleanup');

    const closing = client.close();
    await Promise.resolve();

    expect(drain).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();

    releaseDrain();
    await closing;

    expect(cleanup).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalledOnce();
  });

  it('exposes the generic operator fallback for unresolved channels', async () => {
    const wallet = Wallet.createRandom();
    const store = new MemoryChannelStore();
    const now = Date.now();
    const channelId = `0x${'11'.repeat(32)}`;
    store.upsertChannel({
      sessionId: channelId,
      peerId: '99'.repeat(20),
      role: CHANNEL_ROLE.BUYER,
      sellerEvmAddr: `0x${'99'.repeat(20)}`,
      buyerEvmAddr: wallet.address,
      nonce: 0,
      authMax: '0',
      deadline: Math.floor(now / 1000) + 900,
      previousSessionId: `0x${'00'.repeat(32)}`,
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
    });
    const channelsClient = {
      requestClose: vi.fn().mockResolvedValue('0xrequest'),
      withdraw: vi.fn().mockResolvedValue('0xwithdraw'),
    };
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet,
      payment: { rpcUrl: '' },
      channelStore: store,
      channelsClient: channelsClient as never,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const operator = Wallet.createRandom();

    await expect(client.requestOnChainClose(channelId, operator)).resolves.toBe('0xrequest');
    await expect(client.withdrawTimedOutChannel(channelId, operator)).resolves.toBe('0xwithdraw');
    expect(channelsClient.requestClose).toHaveBeenCalledWith(operator, channelId);
    expect(channelsClient.withdraw).toHaveBeenCalledWith(operator, channelId);
    expect(store.getChannel(channelId)?.status).toBe(CHANNEL_STATUS.TIMEOUT);
    await client.close();
  });

  it('targets the latest active channel for seller-level lifecycle actions', async () => {
    const wallet = Wallet.createRandom();
    const store = new MemoryChannelStore();
    const peerId = '98'.repeat(20);
    const olderChannelId = `0x${'21'.repeat(32)}`;
    const newerChannelId = `0x${'22'.repeat(32)}`;
    const now = Date.now();
    const baseChannel = {
      peerId,
      role: CHANNEL_ROLE.BUYER,
      sellerEvmAddr: `0x${peerId}`,
      buyerEvmAddr: wallet.address,
      nonce: 0,
      authMax: '0',
      deadline: Math.floor(now / 1000) + 900,
      previousSessionId: `0x${'00'.repeat(32)}`,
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
    } as const;
    store.upsertChannel({
      ...baseChannel,
      sessionId: olderChannelId,
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
    });
    store.upsertChannel({
      ...baseChannel,
      sessionId: newerChannelId,
      createdAt: now,
      updatedAt: now,
    });
    const channelsClient = {
      getSession: vi.fn(async (id: string) => ({
        buyer: wallet.address,
        seller: `0x${peerId}`,
        deposit: 500_000n,
        settled: id === olderChannelId ? 100_000n : 0n,
        metadataHash: `0x${'00'.repeat(32)}`,
        deadline: BigInt(Math.floor(now / 1000) + 900),
        settledAt: id === olderChannelId ? BigInt(Math.floor(now / 1000)) : 0n,
        closeRequestedAt: 0n,
        status: id === newerChannelId ? 1 : 2,
      })),
      requestClose: vi.fn().mockResolvedValue('0xrequest'),
    };
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet,
      payment: { rpcUrl: '' },
      channelStore: store,
      channelsClient: channelsClient as never,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const seller = new SellerSession(client, { peerId });
    const operator = Wallet.createRandom();

    await expect(seller.requestOnChainClose(operator)).resolves.toBe('0xrequest');
    expect(channelsClient.requestClose).toHaveBeenCalledWith(operator, newerChannelId);
    await client.close();
  });

  it('keeps an open channel listed and eligible for operator request-close and withdraw after a failed price-mismatch replacement', async () => {
    const wallet = Wallet.createRandom();
    const peerId = '74'.repeat(20);
    const channelId = `0x${'74'.repeat(32)}`;
    const now = Date.now();
    const store = new MemoryChannelStore();
    store.upsertChannel({
      sessionId: channelId,
      peerId,
      role: CHANNEL_ROLE.BUYER,
      sellerEvmAddr: `0x${peerId}`,
      buyerEvmAddr: wallet.address,
      nonce: 0,
      authMax: '100002',
      deadline: Math.floor(now / 1000) + 3600,
      previousSessionId: `0x${'00'.repeat(64)}`,
      previousConsumption: '0',
      tokensDelivered: '100000',
      requestCount: 1,
      reservedAt: now,
      settledAt: null,
      settledAmount: null,
      status: CHANNEL_STATUS.ACTIVE,
      latestBuyerSig: '0x01',
      latestSpendingAuthSig: '0x01',
      latestMetadata: '0x',
      reserveMaxAmount: '500000',
      confirmedReserveAmount: '500000',
      reserveAuthPending: false,
      deferredServiceAttribution: JSON.stringify({
        cumulative: '100002',
        verifiedCost: '100002',
        priceMismatchExcess: '99998',
        entries: [],
      }),
      createdAt: now,
      updatedAt: now,
    });
    const channelsClient = {
      getSession: vi.fn(async () => ({
        buyer: wallet.address,
        seller: `0x${peerId}`,
        deposit: 500_000n,
        settled: 0n,
        metadataHash: `0x${'00'.repeat(32)}`,
        deadline: BigInt(Math.floor(now / 1000) + 3600),
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: 1,
      })),
      requestClose: vi.fn(async () => '0xrequest-close'),
      withdraw: vi.fn(async () => '0xwithdraw'),
    };
    const depositsClient = {
      getBuyerBalance: vi.fn(async () => ({ available: 0n, reserved: 500_000n, lastActivityAt: 0n })),
    };
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet,
      payment: { rpcUrl: '' },
      channelStore: store,
      channelsClient: channelsClient as never,
      depositsClient: depositsClient as never,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const conn = mockConnection(true).connection;
    const resp402 = {
      requestId: 'web-mismatch-fail-1',
      statusCode: 402,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({
        error: 'payment_required',
        channelId,
        minBudgetPerRequest: '10000',
        suggestedAmount: '500000',
        requiredCumulativeAmount: '200000',
      })),
    };
    const req = {
      requestId: 'web-mismatch-fail-1',
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array(),
    };
    const decision = await client.negotiator.handle402(resp402, { peerId }, conn, req);
    expect(decision.action).toBe('return');
    expect(JSON.parse(new TextDecoder().decode(decision.response.body)).code).toBe('insufficient_deposits');

    // Old channel stays ACTIVE in listActiveChannels() and can be closed and withdrawn by ID!
    expect(client.listActiveChannels().map((c) => c.sessionId)).toContain(channelId);
    const operator = Wallet.createRandom();
    await expect(client.requestOnChainClose(channelId, operator)).resolves.toBe('0xrequest-close');
    await expect(client.withdrawTimedOutChannel(channelId, operator)).resolves.toBe('0xwithdraw');
    expect(channelsClient.requestClose).toHaveBeenCalledWith(operator, channelId);
    expect(channelsClient.withdraw).toHaveBeenCalledWith(operator, channelId);
    await client.close();
  });

  it('resolves the on-chain active original channel for SellerSession recovery when an unmined replacement row exists', async () => {
    const wallet = Wallet.createRandom();
    const store = new MemoryChannelStore();
    const peerId = '97'.repeat(20);
    const originalId = `0x${'31'.repeat(32)}`;
    const replacementId = `0x${'32'.repeat(32)}`;
    const now = Date.now();
    const base = {
      peerId,
      role: CHANNEL_ROLE.BUYER,
      sellerEvmAddr: `0x${peerId}`,
      buyerEvmAddr: wallet.address,
      nonce: 0,
      authMax: '100002',
      deadline: Math.floor(now / 1000) + 3600,
      previousSessionId: `0x${'00'.repeat(32)}`,
      previousConsumption: '0',
      tokensDelivered: '0',
      requestCount: 1,
      reservedAt: now - 2_000,
      settledAt: null,
      settledAmount: null,
      status: CHANNEL_STATUS.ACTIVE,
      latestBuyerSig: '0x01',
      latestSpendingAuthSig: '0x01',
      latestMetadata: null,
    } as const;
    store.upsertChannel({
      ...base,
      sessionId: originalId,
      reserveMaxAmount: '500000',
      confirmedReserveAmount: '500000',
      reserveAuthPending: false,
      supersededCommittedFloor: '100002',
      createdAt: now - 2_000,
      updatedAt: now - 2_000,
    });
    store.upsertChannel({
      ...base,
      sessionId: replacementId,
      authMax: '0',
      requestCount: 0,
      reserveSalt: `0x${'32'.repeat(32)}`,
      reserveMaxAmount: '500000',
      confirmedReserveAmount: '0',
      latestReserveAuthSig: '0x02',
      latestReserveDeadline: Math.floor(now / 1000) + 3600,
      reserveAuthPending: true,
      createdAt: now,
      updatedAt: now,
    });
    const channelsClient = {
      getSession: vi.fn(async (id: string) => (id === originalId
        ? {
            buyer: wallet.address,
            seller: `0x${peerId}`,
            deposit: 500_000n,
            settled: 0n,
            metadataHash: `0x${'00'.repeat(32)}`,
            deadline: BigInt(Math.floor(now / 1000) + 3600),
            settledAt: 0n,
            closeRequestedAt: 0n,
            status: 1,
          }
        : {
            buyer: `0x${'00'.repeat(20)}`,
            seller: `0x${'00'.repeat(20)}`,
            deposit: 0n,
            settled: 0n,
            metadataHash: `0x${'00'.repeat(32)}`,
            deadline: 0n,
            settledAt: 0n,
            closeRequestedAt: 0n,
            status: 0,
          })),
      requestClose: vi.fn(async () => '0xrequest-orig'),
      withdraw: vi.fn(async () => '0xwithdraw-orig'),
    };
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet,
      payment: { rpcUrl: '' },
      channelStore: store,
      channelsClient: channelsClient as never,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const seller = new SellerSession(client, { peerId });
    const operator = Wallet.createRandom();

    await expect(seller.requestOnChainClose(operator)).resolves.toBe('0xrequest-orig');
    expect(channelsClient.requestClose).toHaveBeenCalledWith(operator, originalId);
    await expect(seller.withdrawTimedOutChannel(operator)).resolves.toBe('0xwithdraw-orig');
    expect(channelsClient.withdraw).toHaveBeenCalledWith(operator, originalId);
    expect(store.getChannel(originalId)?.status).toBe(CHANNEL_STATUS.TIMEOUT);
    await client.close();
  });

  it('asks for an explicit channelId when multiple locally active channels are ambiguous on-chain or RPC verification fails', async () => {
    const wallet = Wallet.createRandom();
    const peerId = '96'.repeat(20);
    const ch1 = `0x${'41'.repeat(32)}`;
    const ch2 = `0x${'42'.repeat(32)}`;
    const now = Date.now();
    const makeStore = (): MemoryChannelStore => {
      const s = new MemoryChannelStore();
      for (const [id, offset] of [[ch1, -1_000], [ch2, 0]] as const) {
        s.upsertChannel({
          sessionId: id,
          peerId,
          role: CHANNEL_ROLE.BUYER,
          sellerEvmAddr: `0x${peerId}`,
          buyerEvmAddr: wallet.address,
          nonce: 0,
          authMax: '0',
          deadline: Math.floor(now / 1000) + 3600,
          previousSessionId: `0x${'00'.repeat(32)}`,
          previousConsumption: '0',
          tokensDelivered: '0',
          requestCount: 0,
          reservedAt: now + offset,
          settledAt: null,
          settledAmount: null,
          status: CHANNEL_STATUS.ACTIVE,
          latestBuyerSig: null,
          latestSpendingAuthSig: null,
          latestMetadata: null,
          createdAt: now + offset,
          updatedAt: now + offset,
        });
      }
      return s;
    };
    const operator = Wallet.createRandom();

    // Ambiguous: both channels are active on-chain.
    const bothActiveClient = {
      getSession: vi.fn(async () => ({
        buyer: wallet.address,
        seller: `0x${peerId}`,
        deposit: 500_000n,
        settled: 0n,
        metadataHash: `0x${'00'.repeat(32)}`,
        deadline: BigInt(Math.floor(now / 1000) + 3600),
        settledAt: 0n,
        closeRequestedAt: 0n,
        status: 1,
      })),
      requestClose: vi.fn(async () => '0xrequest'),
      withdraw: vi.fn(async () => '0xwithdraw'),
    };
    const clientA = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet,
      payment: { rpcUrl: '' },
      channelStore: makeStore(),
      channelsClient: bothActiveClient as never,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const sellerA = new SellerSession(clientA, { peerId });
    await expect(sellerA.requestOnChainClose(operator)).rejects.toThrow(/explicit channelId/i);
    await expect(sellerA.withdrawTimedOutChannel(operator)).rejects.toThrow(/explicit channelId/i);
    expect(bothActiveClient.requestClose).not.toHaveBeenCalled();
    expect(bothActiveClient.withdraw).not.toHaveBeenCalled();
    await clientA.close();

    // RPC read failure.
    const failingRpcClient = {
      getSession: vi.fn(async () => { throw new Error('rpc down'); }),
      requestClose: vi.fn(async () => '0xrequest'),
      withdraw: vi.fn(async () => '0xwithdraw'),
    };
    const clientB = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet,
      payment: { rpcUrl: '' },
      channelStore: makeStore(),
      channelsClient: failingRpcClient as never,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const sellerB = new SellerSession(clientB, { peerId });
    await expect(sellerB.requestOnChainClose(operator)).rejects.toThrow(/explicit channelId/i);
    await expect(sellerB.withdrawTimedOutChannel(operator)).rejects.toThrow(/explicit channelId/i);
    expect(failingRpcClient.requestClose).not.toHaveBeenCalled();
    expect(failingRpcClient.withdraw).not.toHaveBeenCalled();
    await clientB.close();
  });

  it('finalizes superseded channels to GHOST after browser preflight reserve recovery confirms a mined replacement without AuthAck', async () => {
    const wallet = Wallet.createRandom();
    const store = new MemoryChannelStore();
    const peerId = '95'.repeat(20);
    const oldId = `0x${'51'.repeat(32)}`;
    const replacementId = `0x${'52'.repeat(32)}`;
    const now = Date.now();
    const deadline = Math.floor(now / 1000) + 3600;
    store.upsertChannel({
      sessionId: oldId,
      peerId,
      role: CHANNEL_ROLE.BUYER,
      sellerEvmAddr: `0x${peerId}`,
      buyerEvmAddr: wallet.address,
      nonce: 0,
      authMax: '100002',
      deadline,
      previousSessionId: `0x${'00'.repeat(32)}`,
      previousConsumption: '0',
      tokensDelivered: '0',
      requestCount: 1,
      reservedAt: now - 2_000,
      settledAt: null,
      settledAmount: null,
      status: CHANNEL_STATUS.ACTIVE,
      latestBuyerSig: '0x01',
      latestSpendingAuthSig: '0x01',
      latestMetadata: null,
      reserveMaxAmount: '500000',
      confirmedReserveAmount: '500000',
      reserveAuthPending: false,
      supersededCommittedFloor: '100002',
      createdAt: now - 2_000,
      updatedAt: now - 2_000,
    });
    store.upsertChannel({
      sessionId: replacementId,
      peerId,
      role: CHANNEL_ROLE.BUYER,
      sellerEvmAddr: `0x${peerId}`,
      buyerEvmAddr: wallet.address,
      nonce: 0,
      authMax: '0',
      deadline,
      previousSessionId: `0x${'00'.repeat(32)}`,
      previousConsumption: '0',
      tokensDelivered: '0',
      requestCount: 0,
      reservedAt: now,
      settledAt: null,
      settledAmount: null,
      status: CHANNEL_STATUS.ACTIVE,
      latestBuyerSig: '0x02',
      latestSpendingAuthSig: null,
      latestMetadata: null,
      reserveSalt: `0x${'52'.repeat(32)}`,
      reserveMaxAmount: '500000',
      confirmedReserveAmount: '0',
      latestReserveAuthSig: '0x02',
      latestReserveDeadline: deadline,
      reserveAuthPending: true,
      createdAt: now,
      updatedAt: now,
    });
    const channelsClient = {
      getSession: vi.fn(async (id: string) => ({
        buyer: wallet.address,
        seller: `0x${peerId}`,
        deposit: 500_000n,
        settled: id === oldId ? 100_002n : 0n,
        metadataHash: `0x${'00'.repeat(32)}`,
        deadline: BigInt(deadline),
        settledAt: id === oldId ? BigInt(Math.floor(now / 1000)) : 0n,
        closeRequestedAt: 0n,
        status: id === oldId ? 2 : 1,
      })),
    };
    const client = AntseedWebClient.ephemeral({
      relayUrl: 'http://relay.invalid',
      wallet,
      payment: { rpcUrl: '' },
      channelStore: store,
      channelsClient: channelsClient as never,
      env: {
        RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
        WebSocket: class {} as never,
      },
    });
    const conn = mockConnection(true).connection;

    // Browser preflight recovers the mined replacement from on-chain state with no AuthAck delivered.
    await client.negotiator.recoverPendingReserveBeforeRequest({ peerId }, conn as never);

    expect(client.listActiveChannels().map((c) => c.sessionId)).toEqual([replacementId]);
    expect(store.getChannel(oldId)?.status).toBe(CHANNEL_STATUS.GHOST);
    expect(store.getChannel(oldId)?.supersededCommittedFloor ?? null).toBeNull();
    expect(store.getChannel(replacementId)?.reserveAuthPending).toBe(false);
    expect(store.getChannel(replacementId)?.confirmedReserveAmount).toBe('500000');
    await client.close();
  });
});

describe('sellerSummaryFromMetadata', () => {
  it('normalizes signed relay metadata into the shared buyer view', () => {
    const metadata: PeerMetadata = {
      peerId: '55'.repeat(20) as PeerMetadata['peerId'],
      version: 12,
      region: 'global',
      timestamp: Date.now(),
      signature: '0xsig',
      capabilities: [CONNECTION_CAPABILITY_RESPONSE_AUTH_V1],
      providers: [{
        provider: 'openai',
        services: ['test-model'],
        defaultPricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
        servicePricing: {
          'test-model': { inputUsdPerMillion: 4, outputUsdPerMillion: 20 },
        },
        serviceApiProtocols: { 'test-model': ['openai-chat-completions'] },
        maxConcurrency: 2,
        currentLoad: 0,
      }],
    };

    const seller = sellerSummaryFromMetadata(metadata);
    expect(seller.providers).toEqual(['openai']);
    expect(seller.capabilities).toContain(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1);
    expect(seller.providerPricing?.openai?.services?.['test-model']).toMatchObject({
      inputUsdPerMillion: 4,
      outputUsdPerMillion: 20,
    });
    expect(
      seller.providerServiceApiProtocols?.openai?.services['test-model'],
    ).toEqual(['openai-chat-completions']);
    expect(seller.metadata).toBe(metadata);
  });

  it('takes a service pricing from the healthy upstream among those sharing a provider name', () => {
    const upstream = (price: number, status: 'healthy' | 'failing') => ({
      provider: 'openai',
      services: ['test-model'],
      defaultPricing: { inputUsdPerMillion: price, outputUsdPerMillion: price },
      serviceHealth: { 'test-model': { status } },
      maxConcurrency: 1,
      currentLoad: 0,
    });
    const seller = sellerSummaryFromMetadata({
      peerId: '55'.repeat(20) as PeerMetadata['peerId'],
      version: 13,
      region: 'global',
      timestamp: Date.now(),
      signature: '0xsig',
      providers: [upstream(1, 'healthy'), upstream(9, 'failing')],
    });
    expect(seller.providerPricing?.openai?.services?.['test-model']?.inputUsdPerMillion).toBe(1);
  });
});

class FakeLockManager implements WebLockManagerLike {
  private readonly active = new Set<string>();

  async request<T>(
    name: string,
    options: { mode: 'exclusive'; ifAvailable?: boolean },
    callback: (lock: WebLockLike | null) => Promise<T> | T,
  ): Promise<T> {
    if (this.active.has(name)) {
      if (options.ifAvailable) return callback(null);
      throw new Error('wait mode not implemented by test fake');
    }
    this.active.add(name);
    try {
      return await callback({ name, mode: 'exclusive' });
    } finally {
      this.active.delete(name);
    }
  }
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

function mockConnection(initiallyOpen: boolean): {
  connection: SellerConnection;
  state: { isOpen: boolean; close: ReturnType<typeof vi.fn> };
} {
  const state = {
    isOpen: initiallyOpen,
    close: vi.fn(),
  };
  const connection = {
    get isOpen() { return state.isOpen; },
    state: ConnectionState.Open,
    send: vi.fn(),
    close: state.close,
    on: vi.fn().mockReturnThis(),
    off: vi.fn().mockReturnThis(),
    onFrame: () => {},
    onClose: () => {},
  } as unknown as SellerConnection;
  return { connection, state };
}
