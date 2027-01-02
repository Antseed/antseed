import net, { type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

    // Capture the raw outgoing v2 intro line on the wire before seller-side filtering runs.
    let rawIntroLine = '';
    let captured = false;
    const proxySockets: Socket[] = [];
    const proxy = net.createServer((clientSock) => {
      proxySockets.push(clientSock);
      const upstream = net.connect({ host: '127.0.0.1', port: seller.getListeningPort()! });
      proxySockets.push(upstream);
      let headerBytes = Buffer.alloc(0);
      clientSock.on('data', (chunk: Buffer) => {
        if (!captured) {
          headerBytes = Buffer.concat([headerBytes, chunk]);
          const nl = headerBytes.indexOf(0x0a);
          if (nl !== -1) {
            rawIntroLine = headerBytes.subarray(0, nl).toString('utf8');
            captured = true;
          }
        }
        upstream.write(chunk);
      });
      upstream.on('data', (chunk: Buffer) => { clientSock.write(chunk); });
      clientSock.on('error', () => upstream.destroy());
      upstream.on('error', () => clientSock.destroy());
      clientSock.on('close', () => upstream.destroy());
      upstream.on('close', () => clientSock.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxy.address() as net.AddressInfo).port;
    try {
      const inbound = waitForConnection(seller);
      buyer.createConnection({
        remotePeerId: sellerIdentity.peerId,
        isInitiator: true,
        endpoint: { host: '127.0.0.1', port: proxyPort },
      });

      const conn = await inbound;
      expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1)).toBe(true);
      expect(conn.hasRemoteCapability(CONNECTION_CAPABILITY_RESPONSE_AUTH_V1)).toBe(true);

      expect(captured).toBe(true);
      const wireIntro = JSON.parse(rawIntroLine) as {
        type: string;
        auth: { v?: number };
        capabilities: string[];
        enc?: unknown;
      };
      expect(wireIntro.type).toBe('intro');
      expect(wireIntro.auth.v).toBe(2);
      expect(wireIntro.enc).toBeDefined();
      expect(wireIntro.capabilities.filter((c) => c === CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1)).toHaveLength(1);
      expect(wireIntro.capabilities.filter((c) => c === CONNECTION_CAPABILITY_RESPONSE_AUTH_V1)).toHaveLength(1);
      expect(wireIntro.capabilities).not.toContain('');
      expect(wireIntro.capabilities).not.toContain('x'.repeat(129));
      expect(new Set(wireIntro.capabilities).size).toBe(wireIntro.capabilities.length);
    } finally {
      for (const s of proxySockets) s.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it('declares inference-receipts capability on secondary BuyerIdentityContext connections when workersContractAddress is configured', async () => {
    const seller = trackManager(new ConnectionManager());
    seller.setLocalIdentity(sellerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    // Keep the native WebRTC addon out of Vitest's threaded worker pool while exercising
    // the real TCP ConnectionManager handshake and capability options forwarded by BuyerIdentityContext.
    const initSpy = vi.spyOn(ConnectionManager, 'init').mockImplementation(
      async (iceConfig, options) => new ConnectionManager(iceConfig, options),
    );
    let ctx: BuyerIdentityContext | null = null;
    try {
      ctx = await BuyerIdentityContext.create({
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
      expect(initSpy).toHaveBeenCalledTimes(1);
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
      initSpy.mockRestore();
      if (ctx) await ctx.stop();
    }
  });
});
