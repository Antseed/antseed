import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { indexedDB } from 'fake-indexeddb';
import { Wallet } from 'ethers';
import {
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  ConnectionState,
  toPeerId,
  type PeerMetadata,
} from '@antseed/protocol';
import { BuyerRequestHandler, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from '@antseed/buyer-core';
import { AntseedWebClient, SellerSession, sellerSummaryFromMetadata } from './client.js';
import { SellerConnection } from './connection.js';
import { MemoryChannelStore } from './channel-store.js';
import {
  BuyerAlreadyActiveError,
  type WebLockLike,
  type WebLockManagerLike,
} from './tab-lock.js';

afterEach(() => vi.restoreAllMocks());
// No relay in these tests: a client that reads the relay's seller list finds none.
beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no relay'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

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
      authenticatedSdp: false,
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
      authenticatedSdp: false,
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
      authenticatedSdp: false,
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

  describe('withdrawTimedOutChannel', () => {
    it.each([
      ['a top-up is pending', '1000000'],
      ['the opening reserve is unconfirmed', '0'],
    ])('lets the next request to the seller out when %s', async (_label, confirmedReserveAmount) => {
      const { client, store, channels: [channel] } = withdrawFixture([{ confirmedReserveAmount }]);
      const { bpm } = client.negotiator;
      expect(bpm.hasPendingReserveAuth(channel!.peerId)).toBe(true);
      vi.spyOn(SellerConnection, 'connect').mockResolvedValue(mockConnection(true).connection);
      const response = { requestId: 'req', statusCode: 200, headers: {}, body: new Uint8Array() };
      const send = vi.spyOn(BuyerRequestHandler.prototype, 'sendRequest').mockResolvedValue(response);

      await expect(client.withdrawTimedOutChannel(channel!.sessionId, Wallet.createRandom()))
        .resolves.toBe('0xwithdraw');

      const request = { requestId: 'req', method: 'POST', path: '/v1/chat/completions', headers: {}, body: new Uint8Array() };
      await expect(client.sendRequest({ peerId: toPeerId(channel!.peerId) }, request)).resolves.toBe(response);
      expect(send).toHaveBeenCalledOnce();
      expect(store.getChannel(channel!.sessionId)?.status).toBe(CHANNEL_STATUS.TIMEOUT);
      expect(bpm.hasPendingReserveAuth(channel!.peerId)).toBe(false);
      await client.close();
    });

    it('keeps the live channel and its pending reserve when an older channel is withdrawn', async () => {
      const { client, store, channels: [older, live] } = withdrawFixture([
        { confirmedReserveAmount: '1000000' },
        { confirmedReserveAmount: '1000000', authMax: '700000' },
      ]);

      await client.withdrawTimedOutChannel(older!.sessionId, Wallet.createRandom());

      expect(store.getChannel(older!.sessionId)?.status).toBe(CHANNEL_STATUS.TIMEOUT);
      expectLiveWithPendingReserve(client, live!);
      await client.close();
    });

    it('keeps a channel that replaced the withdrawn one while the transaction was mined', async () => {
      const { client, store, channels: [withdrawn], withdraw } = withdrawFixture([{ confirmedReserveAmount: '1000000' }]);
      const replacement = pendingReserveChannel(withdrawn!.buyerEvmAddr, 1, { confirmedReserveAmount: '1000000', authMax: '700000' });
      withdraw.mockImplementation(async () => {
        store.upsertChannel(replacement);
        client.negotiator.bpm.adoptPersistedAuthorization(replacement);
        return '0xwithdraw';
      });

      await client.withdrawTimedOutChannel(withdrawn!.sessionId, Wallet.createRandom());

      expect(store.getChannel(withdrawn!.sessionId)?.status).toBe(CHANNEL_STATUS.TIMEOUT);
      expectLiveWithPendingReserve(client, replacement);
      await client.close();
    });

    it('changes nothing when the withdraw transaction fails', async () => {
      const { client, store, channels: [channel], withdraw } = withdrawFixture([
        { confirmedReserveAmount: '1000000', authMax: '700000' },
      ]);
      withdraw.mockRejectedValue(new Error('CloseNotReady'));

      await expect(client.withdrawTimedOutChannel(channel!.sessionId, Wallet.createRandom())).rejects.toThrow('CloseNotReady');

      expect(store.getChannel(channel!.sessionId)).toEqual(channel);
      expectLiveWithPendingReserve(client, channel!);
      await client.close();
    });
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
});

describe('connect by seller ID', () => {
  const listedPeerId = '5a'.repeat(20);
  const relayList = (peerIds = [listedPeerId], inputUsdPerMillion = 3): Response => new Response(JSON.stringify({
    peers: peerIds.map((peerId) => ({
      peerId,
      version: 12,
      region: 'global',
      timestamp: Date.now(),
      signature: '0xsig',
      capabilities: [],
      providers: [{
        provider: 'openai',
        services: ['test-model'],
        defaultPricing: { inputUsdPerMillion, outputUsdPerMillion: 15 },
        maxConcurrency: 2,
        currentLoad: 0,
      }],
    })),
    static: [],
    updatedAt: new Date().toISOString(),
  }), { status: 200 });
  const ephemeralClient = (): AntseedWebClient => AntseedWebClient.ephemeral({
    relayUrl: 'http://relay.invalid',
    wallet: Wallet.createRandom(),
    payment: { rpcUrl: '' },
    env: {
      RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
      WebSocket: class {} as never,
    },
  });

  it('prices requests at the price the relay lists for the seller, reading the list when it does not list it yet', async () => {
    const joinedPeerId = '5b'.repeat(20);
    let joined = false;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => relayList(joined ? [listedPeerId, joinedPeerId] : [listedPeerId]));
    vi.spyOn(SellerConnection, 'connect').mockImplementation(async () => mockConnection(true).connection);
    const client = ephemeralClient();

    // Two connects at once share one read.
    const [session] = await Promise.all([client.connect(listedPeerId), client.connect('5c'.repeat(20))]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(session.peer.defaultInputUsdPerMillion).toBe(3);
    expect(session.peer.providerPricing?.openai?.defaults).toMatchObject({ inputUsdPerMillion: 3, outputUsdPerMillion: 15 });

    // A seller the relay lists later is found by the next read; a listed one needs none.
    joined = true;
    const later = await client.connect(joinedPeerId);
    await client.connect(listedPeerId);
    expect(later.peer.defaultInputUsdPerMillion).toBe(3);
    expect(fetch).toHaveBeenCalledTimes(2);
    await client.close();
  });

  it('sends no ranking request to a seller that lists two services it could mean, and routes to neither', async () => {
    const at = (priceUsd: number) => ({
      provider: 'alpha', services: ['route'], defaultPricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, maxConcurrency: 1, currentLoad: 0,
      serviceApiProtocols: { route: ['irp-suggest' as const] },
      serviceUnitBillingModels: { route: { 'irp-suggest': { version: 1 as const, components: [{ unit: 'completed_requests' as const, priceUsd }] } } },
    });
    const list = JSON.parse(await relayList().text());
    list.peers[0].providers = [at(0.001), at(0.02)];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(list), { status: 200 }));
    const { connection } = mockConnection(true);
    vi.spyOn(SellerConnection, 'connect').mockResolvedValue(connection);
    const send = vi.spyOn(connection, 'send');
    const client = ephemeralClient();
    const session = await client.connect(listedPeerId);
    expect(session.peer.providers).toEqual([]);
    expect(session.peer.metadata!.providers).toHaveLength(2);
    send.mockClear();
    await expect(session.request({ path: '/v1/routing/rank', body: '{}' })).rejects.toThrow('exactly one service');
    expect(send).not.toHaveBeenCalled();
    await client.close();
  });

  it('uses the list sellers() returned, and the caller\'s pricing without reading the list', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => relayList());
    vi.spyOn(SellerConnection, 'connect').mockImplementation(async () => mockConnection(true).connection);
    const client = ephemeralClient();

    await client.sellers();
    const listed = await client.connect(listedPeerId);
    const priced = await client.connect('5c'.repeat(20), { defaultInputUsdPerMillion: 1, defaultOutputUsdPerMillion: 2 });

    expect(listed.peer.defaultInputUsdPerMillion).toBe(3);
    expect(priced.peer.defaultInputUsdPerMillion).toBe(1);
    expect(fetch).toHaveBeenCalledOnce();
    expect(console.warn).not.toHaveBeenCalled();
    await client.close();
  });

  it('forgets a seller the relay no longer lists, and takes its price when it is listed again', async () => {
    let reply = (): Response | Promise<Response> => relayList();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply());
    vi.spyOn(SellerConnection, 'connect').mockImplementation(async () => mockConnection(true).connection);
    const client = ephemeralClient();

    await client.sellers();
    // A list that cannot be read keeps the last one.
    reply = () => new Response('', { status: 500 });
    await expect(client.sellers()).rejects.toThrow();
    expect((await client.connect(listedPeerId)).peer.defaultInputUsdPerMillion).toBe(3);
    // So does one whose discovered sellers are stale: it lists only the static ones, and never
    // overwrites a cached priced seller that is also listed as static.
    reply = async () => new Response(JSON.stringify({
      ...(await relayList().json()),
      static: [{ peerId: listedPeerId, host: '127.0.0.1', port: 1 }, { peerId: '5d'.repeat(20), host: '127.0.0.1', port: 2 }],
      updatedAt: new Date(0).toISOString(),
    }));
    expect(await client.sellers()).toHaveLength(2);
    expect((await client.connect(listedPeerId)).peer.defaultInputUsdPerMillion).toBe(3);
    expect(fetch).toHaveBeenCalledTimes(3);

    reply = () => relayList([]);
    expect(await client.sellers()).toEqual([]);
    reply = () => relayList([listedPeerId], 5);
    const session = await client.connect(listedPeerId);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(session.peer.defaultInputUsdPerMillion).toBe(5);
    await client.close();
  });

  it('connects when the relay list cannot be read, and says once, on a request, that the seller has no known price', async () => {
    vi.spyOn(SellerConnection, 'connect').mockImplementation(async () => mockConnection(true).connection);
    const answer = { requestId: 'r', statusCode: 200, headers: {}, body: new Uint8Array() };
    vi.spyOn(BuyerRequestHandler.prototype, 'sendRequest').mockResolvedValue(answer);
    const client = ephemeralClient();
    const peerId = '5d'.repeat(20);

    const session = await client.connect(peerId);
    await client.connect(peerId);
    expect(session.peer.providerPricing).toBeUndefined();
    expect(console.warn).not.toHaveBeenCalled();
    await session.request({ path: '/v1/chat/completions', body: JSON.stringify({ model: 'test-model' }) });
    await session.request({ path: '/v1/chat/completions', body: JSON.stringify({ model: 'test-model' }) });
    expect(console.warn).toHaveBeenCalledOnce();
    expect(vi.mocked(console.warn).mock.calls[0]![0]).toContain('Pass its pricing to connect()');
    // The failed read is tried again by the next connect().
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);

    // With its pricing passed to connect(), and no providers, the seller has a price: no warning.
    const priced = await client.connect('5e'.repeat(20), { providerPricing: { openai: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } } });
    await priced.request({ path: '/v1/chat/completions', body: JSON.stringify({ model: 'test-model' }) });
    expect(console.warn).toHaveBeenCalledOnce();
    await client.close();
  });

  it('keeps the session\'s capabilities when the listed metadata names others', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      peers: [{
        peerId: listedPeerId, version: 12, region: 'global', timestamp: Date.now(), signature: '0xsig',
        capabilities: [CONNECTION_CAPABILITY_SIGNED_SDP_V1],
        providers: [{ provider: 'openai', services: ['test-model'], defaultPricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }, maxConcurrency: 2, currentLoad: 0 }],
      }],
      static: [],
      updatedAt: new Date().toISOString(),
    }), { status: 200 }));
    // An open session whose SDP was not signed.
    vi.spyOn(SellerConnection, 'connect').mockImplementation(async () => mockConnection(true).connection);
    const answer = { requestId: 'r', statusCode: 200, headers: {}, body: new Uint8Array() };
    vi.spyOn(BuyerRequestHandler.prototype, 'sendRequest').mockResolvedValue(answer);
    const client = ephemeralClient();

    const session = await client.connect(listedPeerId);
    await expect(session.request({ path: '/v1/chat/completions', body: JSON.stringify({ model: 'test-model' }) })).resolves.toBe(answer);
    expect(session.peer.defaultInputUsdPerMillion).toBe(3);
    expect(session.peer.metadata?.providers[0]?.provider).toBe('openai');
    await client.close();
  });

  it('refreshes cached pricing after maxSellerSnapshotAgeMs and ignores out-of-order older reads', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_700_000_000_000);
      vi.spyOn(SellerConnection, 'connect').mockImplementation(async () => mockConnection(true).connection);
      const client = AntseedWebClient.ephemeral({
        relayUrl: 'http://relay.invalid',
        wallet: Wallet.createRandom(),
        payment: { rpcUrl: '' },
        maxSellerSnapshotAgeMs: 60_000,
        env: { RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection, WebSocket: class {} as never },
      });

      let resolveFirst!: (res: Response) => void;
      const firstFetch = new Promise<Response>((resolve) => { resolveFirst = resolve; });
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockImplementationOnce(() => firstFetch)
        .mockImplementationOnce(async () => relayList([listedPeerId], 7))
        .mockImplementationOnce(async () => relayList([listedPeerId], 9));

      // Second read starts and finishes before the first: the late first response must not overwrite it.
      const older = client.sellers();
      const newer = client.sellers();
      await newer;
      resolveFirst(relayList([listedPeerId], 3));
      await older;
      expect((await client.connect(listedPeerId)).peer.defaultInputUsdPerMillion).toBe(7);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // Once the snapshot ages past maxSellerSnapshotAgeMs, connect() reads a fresh list.
      vi.advanceTimersByTime(61_000);
      expect((await client.connect(listedPeerId)).peer.defaultInputUsdPerMillion).toBe(9);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a hanging relay list read and rejects connect() if closed while awaiting it', async () => {
    vi.spyOn(SellerConnection, 'connect').mockImplementation(async () => mockConnection(true).connection);
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });

    // Closing while connect() awaits a hanging /sellers read unblocks and rejects.
    const closingClient = ephemeralClient();
    const pendingConnect = closingClient.connect(listedPeerId);
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    await closingClient.close();
    expect(capturedSignal?.aborted).toBe(true);
    await expect(pendingConnect).rejects.toThrow('AntseedWebClient is closed');

    // A hanging /sellers read times out and still returns the open session.
    vi.useFakeTimers();
    try {
      const client = ephemeralClient();
      const timedConnect = client.connect(listedPeerId);
      await vi.advanceTimersByTimeAsync(5_100);
      const session = await timedConnect;
      expect(session.peer.providerPricing).toBeUndefined();
      await client.close();
    } finally {
      vi.useRealTimers();
    }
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

  it('leaves out names a buyer cannot match, and keeps the signed document as it was', () => {
    const provider = (name: string, services: string[], price: number) => ({
      provider: name, services, defaultPricing: { inputUsdPerMillion: price, outputUsdPerMillion: price }, maxConcurrency: 1, currentLoad: 0,
    });
    const metadata: PeerMetadata = {
      peerId: '55'.repeat(20) as PeerMetadata['peerId'], version: 12, region: 'global', timestamp: Date.now(), signature: '0xsig',
      providers: [provider('openai', ['model-a'], 1), provider('OpenAI', ['model-a'], 50), provider('other', ['model-b', 'model-c '], 3)],
    };
    const signed = structuredClone(metadata);
    const seller = sellerSummaryFromMetadata(metadata);
    expect(seller.providers).toEqual(['other']);
    expect(Object.keys(seller.providerPricing!)).toEqual(['other']);
    expect(Object.keys(seller.providerPricing!.other!.services!)).toEqual(['model-b']);
    expect([seller.defaultInputUsdPerMillion, seller.defaultOutputUsdPerMillion]).toEqual([3, 3]);
    expect(seller.metadata).toBe(metadata);
    expect(metadata).toEqual(signed);
    expect(sellerSummaryFromMetadata({ ...metadata, providers: metadata.providers.slice(0, 2) })).toMatchObject({ providers: [], defaultInputUsdPerMillion: undefined });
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

/** A stored paid channel whose latest ReserveAuth (2 USDC) was signed but never confirmed; a higher `index` is newer. */
function pendingReserveChannel(buyerEvmAddr: string, index: number, overrides: Partial<StoredChannel>): StoredChannel {
  const peerId = '97'.repeat(20);
  const createdAt = Date.now() + index;
  const deadline = Math.floor(createdAt / 1000) + 900;
  return {
    sessionId: `0x${`3${index}`.repeat(32)}`,
    peerId,
    role: CHANNEL_ROLE.BUYER,
    sellerEvmAddr: `0x${peerId}`,
    buyerEvmAddr,
    nonce: 0,
    authMax: '0',
    deadline,
    previousSessionId: `0x${'00'.repeat(32)}`,
    previousConsumption: '0',
    tokensDelivered: '0',
    requestCount: 0,
    reservedAt: createdAt,
    settledAt: null,
    settledAmount: null,
    status: CHANNEL_STATUS.ACTIVE,
    latestBuyerSig: '0x01',
    latestSpendingAuthSig: null,
    latestMetadata: null,
    reserveSalt: `0x${'44'.repeat(32)}`,
    reserveMaxAmount: '2000000',
    latestReserveAuthSig: '0x02',
    latestReserveDeadline: deadline,
    reserveAuthPending: true,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

/** A client that restored these channels with one seller, oldest first, and whose on-chain withdraw succeeds. */
function withdrawFixture(overrides: Array<Partial<StoredChannel>>) {
  const wallet = Wallet.createRandom();
  const store = new MemoryChannelStore();
  const channels = overrides.map((fields, index) => pendingReserveChannel(wallet.address, index, fields));
  for (const channel of channels) store.upsertChannel(channel);
  const withdraw = vi.fn().mockResolvedValue('0xwithdraw');
  const client = AntseedWebClient.ephemeral({
    relayUrl: 'http://relay.invalid',
    wallet,
    payment: { rpcUrl: '' },
    channelStore: store,
    channelsClient: { withdraw } as never,
    env: {
      RTCPeerConnection: class {} as unknown as typeof RTCPeerConnection,
      WebSocket: class {} as never,
    },
  });
  return { client, store, channels, withdraw };
}

function expectLiveWithPendingReserve(client: AntseedWebClient, channel: StoredChannel): void {
  const { bpm } = client.negotiator;
  expect(bpm.getActiveSession(channel.peerId)?.sessionId).toBe(channel.sessionId);
  expect(bpm.hasPendingReserveAuth(channel.peerId)).toBe(true);
  expect(bpm.canReplayReserveAuth(channel.peerId)).toBe(true);
  expect(bpm.getCumulativeAmount(channel.peerId)).toBe(BigInt(channel.authMax));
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
    authenticatedSdp: false,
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
