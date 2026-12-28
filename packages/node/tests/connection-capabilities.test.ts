import net, { type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BuyerIdentityContext } from '../src/buyer-identity-context.js';
import { buildConnectionAuthEnvelope } from '../src/p2p/connection-auth.js';
import { ConnectionManager, type PeerConnection } from '../src/p2p/connection-manager.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1, CONNECTION_CAPABILITY_RESPONSE_AUTH_V1 } from '../src/types/protocol.js';

const sellerIdentity = identityFromPrivateKeyHex('11'.repeat(32));
const buyerIdentity = identityFromPrivateKeyHex('22'.repeat(32));

const managers: ConnectionManager[] = [];
const sockets: Socket[] = [];

function trackManager(manager: ConnectionManager): ConnectionManager {
  managers.push(manager);
  return manager;
}

function waitForConnection(manager: ConnectionManager): Promise<PeerConnection> {
  return new Promise((resolve) => manager.once('connection', resolve));
}

function connectSocket(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    sockets.push(socket);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

describe('connection capabilities', () => {
  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.destroy();
    }
    for (const manager of managers.splice(0)) {
      manager.closeAll();
      await manager.stopListening();
    }
  });

  it('treats peers without capabilities as old clients', async () => {
    const seller = trackManager(new ConnectionManager());
    seller.setLocalIdentity(sellerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const inbound = waitForConnection(seller);
    const socket = await connectSocket(seller.getListeningPort()!);
    socket.write(JSON.stringify({
      type: 'intro',
      auth: buildConnectionAuthEnvelope('intro', buyerIdentity.peerId, buyerIdentity.wallet),
    }) + '\n');

    const conn = await inbound;
    expect(conn.remotePeerId).toBe(buyerIdentity.peerId);
    expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1)).toBe(false);
  });

  it('records response-auth support from new clients', async () => {
    const seller = trackManager(new ConnectionManager());
    const buyer = trackManager(new ConnectionManager(undefined, { allowPrivateAddresses: true }));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const inbound = waitForConnection(seller);
    buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      endpoint: { host: '127.0.0.1', port: seller.getListeningPort()! },
    });

    const conn = await inbound;
    expect(conn.remotePeerId).toBe(buyerIdentity.peerId);
    expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1)).toBe(true);
    // Inference receipts are off by default: a seller sends none to this buyer.
    expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1)).toBe(false);
  });

  it('declares the capabilities a node switched on, beside the built-in ones', async () => {
    const seller = trackManager(new ConnectionManager());
    const buyer = trackManager(new ConnectionManager(undefined, {
      allowPrivateAddresses: true,
      capabilities: [CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1],
    }));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const inbound = waitForConnection(seller);
    buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      endpoint: { host: '127.0.0.1', port: seller.getListeningPort()! },
    });

    const conn = await inbound;
    expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1)).toBe(true);
    expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1)).toBe(true);
  });

  it('normalizes and deduplicates configured capabilities and carries them on encrypted v2 handshakes', async () => {
    const seller = trackManager(new ConnectionManager(undefined, { requireSecureTransport: true }));
    const buyer = trackManager(new ConnectionManager(undefined, {
      allowPrivateAddresses: true,
      requireSecureTransport: true,
      capabilities: [
        CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1,
        CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1,
        CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
        '',
        'x'.repeat(129),
      ],
    }));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const inbound = waitForConnection(seller);
    buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      endpoint: { host: '127.0.0.1', port: seller.getListeningPort()! },
    });

    const conn = await inbound;
    expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1)).toBe(true);
    expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1)).toBe(true);
  });

  it('declares inference-receipts capability on secondary BuyerIdentityContext connections when workersContractAddress is configured', async () => {
    const seller = trackManager(new ConnectionManager());
    seller.setLocalIdentity(sellerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const ctx = await BuyerIdentityContext.create({
      name: 'secondary',
      identity: buyerIdentity,
      paymentConfig: {
        rpcUrl: 'http://127.0.0.1:1',
        depositsContractAddress: `0x${'dd'.repeat(20)}`,
        channelsContractAddress: `0x${'cc'.repeat(20)}`,
        usdcAddress: `0x${'ee'.repeat(20)}`,
        identityRegistryAddress: `0x${'ff'.repeat(20)}`,
        workersContractAddress: `0x${'ab'.repeat(20)}`,
        chainId: 31337,
        defaultAuthDurationSecs: 3600,
        maxPerRequestUsdc: 1_000_000n,
        maxReserveAmountUsdc: 10_000_000n,
        dataDir: '/nonexistent',
      },
      freeUsage: null,
      requestHandler: {},
      allowPrivateAddresses: true,
      emit: () => {},
      shared: {
        channelStore: null,
        depositsClient: null,
        channelsClient: null,
        sellerAddressResolver: null,
        verificationStorage: null,
        verificationSampler: null,
        peerCapabilities: new Map(),
        isChainReachable: () => true,
        onChainReadFailure: () => {},
      },
    });
    try {
      const inbound = waitForConnection(seller);
      await ctx.connect({
        peerId: sellerIdentity.peerId,
        lastSeen: Date.now(),
        providers: [],
        publicAddress: `127.0.0.1:${seller.getListeningPort()!}`,
      });
      const conn = await inbound;
      expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1)).toBe(true);
    } finally {
      await ctx.stop();
    }
  });
});
