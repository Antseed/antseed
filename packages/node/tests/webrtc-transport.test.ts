import net, { type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildConnectionAuthEnvelope } from '../src/p2p/connection-auth.js';
import { ConnectionManager, INBOUND_AT_CAPACITY_MESSAGE, type PeerConnection } from '../src/p2p/connection-manager.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { ConnectionState } from '../src/types/connection.js';
import {
  CONNECTION_CAPABILITY_TCP_ENC_V1,
  CONNECTION_CAPABILITY_WEBRTC_V1,
} from '../src/types/protocol.js';

const sellerIdentity = identityFromPrivateKeyHex('44'.repeat(32));
const buyerIdentity = identityFromPrivateKeyHex('55'.repeat(32));
const buyer2Identity = identityFromPrivateKeyHex('66'.repeat(32));
const buyer3Identity = identityFromPrivateKeyHex('77'.repeat(32));

// Runs in its own worker: transport-mode detection is a process-wide static.
const probe = await ConnectionManager.init(undefined);
const webrtcAvailable = probe.supportsWebRtc;

const managers: ConnectionManager[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];

function trackManager(manager: ConnectionManager): ConnectionManager {
  managers.push(manager);
  return manager;
}

function waitForConnection(manager: ConnectionManager): Promise<PeerConnection> {
  return new Promise((resolve) => manager.once('connection', resolve));
}

function waitForOpen(conn: PeerConnection): Promise<void> {
  return new Promise((resolve, reject) => {
    if (conn.state === 'open') return resolve();
    conn.on('error', () => {});
    conn.on('stateChange', (state) => {
      if (state === 'open') resolve();
      if (state === 'failed' || state === 'closed') reject(new Error(`connection ${state}`));
    });
  });
}

function waitForMessage(conn: PeerConnection): Promise<Uint8Array> {
  return new Promise((resolve) => conn.once('message', resolve));
}

const iceConfig = { iceServers: [] };

describe.skipIf(!webrtcAvailable)('webrtc transport', () => {
  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.destroy();
    }
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const manager of managers.splice(0)) {
      manager.closeAll();
      await manager.stopListening();
    }
  });

  it('connects over webrtc with signed sdp when the peer advertises support', async () => {
    const seller = trackManager(new ConnectionManager(iceConfig));
    const buyer = trackManager(new ConnectionManager(iceConfig));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const inboundPromise = waitForConnection(seller);
    const outbound = buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint: { host: '127.0.0.1', port: seller.getListeningPort()! },
      remoteCapabilities: [CONNECTION_CAPABILITY_WEBRTC_V1],
    });

    const inbound = await inboundPromise;
    await Promise.all([waitForOpen(outbound), waitForOpen(inbound)]);
    expect(outbound.isEncryptedTransport).toBe(true);
    expect(inbound.isEncryptedTransport).toBe(true);
    expect(inbound.hasRemoteCapability(CONNECTION_CAPABILITY_WEBRTC_V1)).toBe(true);

    const inboundMessage = waitForMessage(inbound);
    outbound.send(new TextEncoder().encode('over dtls'));
    expect(new TextDecoder().decode(await inboundMessage)).toBe('over dtls');

    const outboundMessage = waitForMessage(outbound);
    inbound.send(new TextEncoder().encode('reply over dtls'));
    expect(new TextDecoder().decode(await outboundMessage)).toBe('reply over dtls');
  }, 20_000);

  it('prefers encrypted tcp when the peer supports both transports', async () => {
    const seller = trackManager(new ConnectionManager(iceConfig));
    const buyer = trackManager(new ConnectionManager(iceConfig));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const inboundPromise = waitForConnection(seller);
    const outbound = buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint: { host: '127.0.0.1', port: seller.getListeningPort()! },
      remoteCapabilities: [CONNECTION_CAPABILITY_WEBRTC_V1, CONNECTION_CAPABILITY_TCP_ENC_V1],
    });

    const inbound = await inboundPromise;
    await waitForOpen(outbound);
    expect(outbound.transportDescription).toBe('tcp-encrypted');
    // Data channels cap messages at ~256 KiB; TCP must carry full 1 MiB chunks.
    const big = new Uint8Array(1024 * 1024).fill(7);
    const inboundMessage = waitForMessage(inbound);
    outbound.send(big);
    expect(await inboundMessage).toHaveLength(big.length);
  }, 20_000);

  it('falls back to tcp when the peer does not advertise webrtc', async () => {
    const seller = trackManager(new ConnectionManager(iceConfig));
    const buyer = trackManager(new ConnectionManager(iceConfig));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const inboundPromise = waitForConnection(seller);
    const outbound = buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint: { host: '127.0.0.1', port: seller.getListeningPort()! },
      remoteCapabilities: [CONNECTION_CAPABILITY_TCP_ENC_V1],
    });

    const inbound = await inboundPromise;
    await waitForOpen(outbound);
    // Encrypted TCP, not a data channel: the seller sees an intro, not a hello.
    expect(inbound.hasRemoteCapability(CONNECTION_CAPABILITY_WEBRTC_V1)).toBe(true);
    const inboundMessage = waitForMessage(inbound);
    outbound.send(new TextEncoder().encode('tcp fallback'));
    expect(new TextDecoder().decode(await inboundMessage)).toBe('tcp fallback');
  }, 20_000);

  it('keeps a strict WebRTC handshake alive when a delayed aborted legacy hello arrives after it', async () => {
    const seller = trackManager(new ConnectionManager(iceConfig));
    const buyer = trackManager(new ConnectionManager(iceConfig));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });
    const sellerPort = seller.getListeningPort()!;

    // Pre-open a raw TCP stream representing an aborted legacy attempt whose hello is delayed in flight.
    const delayedLegacyWhileConnecting = net.connect({ host: '127.0.0.1', port: sellerPort });
    sockets.push(delayedLegacyWhileConnecting);
    await new Promise<void>((resolve) => delayedLegacyWhileConnecting.once('connect', resolve));

    // Proxy the strict connection so we inject the delayed legacy hello AFTER the seller
    // accepts the strict hello, while the strict WebRTC handshake is still connecting.
    const proxy = net.createServer((client) => {
      sockets.push(client);
      const upstream = net.connect({ host: '127.0.0.1', port: sellerPort });
      sockets.push(upstream);
      let sawHello = false;
      let buffered = '';
      const heldChunks: Buffer[] = [];
      let releaseToUpstream = false;

      client.on('data', (chunk) => {
        if (releaseToUpstream) {
          upstream.write(chunk);
          return;
        }
        if (!sawHello) {
          buffered += chunk.toString('utf8');
          const nl = buffered.indexOf('\n');
          if (nl < 0) return;
          sawHello = true;
          const helloLine = buffered.slice(0, nl + 1);
          const rest = buffered.slice(nl + 1);
          upstream.write(helloLine);
          if (rest.length > 0) heldChunks.push(Buffer.from(rest, 'utf8'));

          // Give the seller a beat to accept the strict hello, then deliver the delayed legacy hello + EOF.
          setTimeout(() => {
            const legacyHello = buildConnectionAuthEnvelope('hello', buyerIdentity.peerId, buyerIdentity.wallet);
            delayedLegacyWhileConnecting.write(JSON.stringify({ type: 'hello', auth: legacyHello }) + '\n');
            setTimeout(() => {
              delayedLegacyWhileConnecting.destroy();
              releaseToUpstream = true;
              for (const held of heldChunks.splice(0)) upstream.write(held);
            }, 30);
          }, 30);
          return;
        }
        heldChunks.push(chunk);
      });
      upstream.on('data', (chunk) => client.write(chunk));
      const closeBoth = (): void => { client.destroy(); upstream.destroy(); };
      client.on('error', closeBoth);
      upstream.on('error', closeBoth);
      client.on('close', closeBoth);
      upstream.on('close', closeBoth);
    });
    servers.push(proxy);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyAddress = proxy.address();
    if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('no proxy port');

    const inboundConnections: PeerConnection[] = [];
    const firstInboundPromise = new Promise<PeerConnection>((resolve) => {
      seller.on('connection', (conn) => {
        inboundConnections.push(conn);
        if (inboundConnections.length === 1) resolve(conn);
      });
    });

    const outbound = buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint: { host: '127.0.0.1', port: proxyAddress.port },
      remoteCapabilities: [CONNECTION_CAPABILITY_WEBRTC_V1],
    });

    const [, inbound] = await Promise.all([waitForOpen(outbound), firstInboundPromise]);
    expect(inboundConnections).toHaveLength(1);
    expect(inbound.state).toBe(ConnectionState.Open);

    // Also verify a delayed aborted legacy hello arriving AFTER the strict connection is already open
    // does not displace or tear down the open strict connection.
    const delayedLegacyWhileOpen = net.connect({ host: '127.0.0.1', port: sellerPort });
    sockets.push(delayedLegacyWhileOpen);
    await new Promise<void>((resolve) => delayedLegacyWhileOpen.once('connect', resolve));
    const secondLegacyHello = buildConnectionAuthEnvelope('hello', buyerIdentity.peerId, buyerIdentity.wallet);
    delayedLegacyWhileOpen.write(JSON.stringify({ type: 'hello', auth: secondLegacyHello }) + '\n');
    await new Promise((r) => setTimeout(r, 40));
    delayedLegacyWhileOpen.destroy();
    await new Promise((r) => setTimeout(r, 40));

    expect(inboundConnections).toHaveLength(1);
    expect(seller.getConnection(buyerIdentity.peerId)).toBe(inbound);
    expect(outbound.state).toBe(ConnectionState.Open);
    expect(inbound.state).toBe(ConnectionState.Open);

    const inboundMsg = waitForMessage(inbound);
    outbound.send(new TextEncoder().encode('strict survives connecting and open races'));
    expect(new TextDecoder().decode(await inboundMsg)).toBe('strict survives connecting and open races');

    const outboundMsg = waitForMessage(outbound);
    inbound.send(new TextEncoder().encode('seller reply on surviving strict channel'));
    expect(new TextDecoder().decode(await outboundMsg)).toBe('seller reply on surviving strict channel');
  }, 20_000);

  it('does not double-charge inbound capacity slots during a WebRTC replacement handshake', async () => {
    const seller = trackManager(new ConnectionManager(iceConfig, { maxInboundConnections: 2 }));
    const buyer1 = trackManager(new ConnectionManager(iceConfig));
    const buyer2 = trackManager(new ConnectionManager(iceConfig));
    const buyer3 = trackManager(new ConnectionManager(iceConfig));
    seller.setLocalIdentity(sellerIdentity);
    buyer1.setLocalIdentity(buyerIdentity);
    buyer2.setLocalIdentity(buyer2Identity);
    buyer3.setLocalIdentity(buyer3Identity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });
    const sellerPort = seller.getListeningPort()!;

    // Buyer 1 opens a live WebRTC connection (slot 1 of 2).
    const conn1 = buyer1.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint: { host: '127.0.0.1', port: sellerPort },
      remoteCapabilities: [CONNECTION_CAPABILITY_WEBRTC_V1],
    });
    await waitForOpen(conn1);

    // Buyer 1 starts an in-flight replacement hello while still connected — must share Buyer 1's single slot
    // and leave Buyer 1's incumbent connection open until the replacement finishes handshaking.
    const pendingReplacement = net.connect({ host: '127.0.0.1', port: sellerPort });
    sockets.push(pendingReplacement);
    await new Promise<void>((resolve) => pendingReplacement.once('connect', resolve));
    const replacementHello = buildConnectionAuthEnvelope('hello', buyerIdentity.peerId, buyerIdentity.wallet);
    pendingReplacement.write(JSON.stringify({ type: 'hello', auth: replacementHello }) + '\n');
    await new Promise((r) => setTimeout(r, 40));
    expect(conn1.state).toBe(ConnectionState.Open);

    // Buyer 2 must still get slot 2 of 2 even while Buyer 1 has a pending replacement handshake.
    const conn2 = buyer2.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint: { host: '127.0.0.1', port: sellerPort },
      remoteCapabilities: [CONNECTION_CAPABILITY_WEBRTC_V1],
    });
    await waitForOpen(conn2);
    expect(conn1.state).toBe(ConnectionState.Open);

    // Buyer 3 exceeds maxInboundConnections (2) and must be refused with the capacity message.
    const conn3 = buyer3.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint: { host: '127.0.0.1', port: sellerPort },
      remoteCapabilities: [CONNECTION_CAPABILITY_WEBRTC_V1],
    });
    const conn3Failure = await new Promise<Error | null>((resolve) => {
      conn3.on('error', () => {});
      conn3.on('stateChange', (state) => {
        if (state === ConnectionState.Open) resolve(null);
        if (state === ConnectionState.Failed || state === ConnectionState.Closed) {
          resolve(conn3.failureReason ?? new Error(state));
        }
      });
    });
    expect(conn3Failure?.message).toBe(INBOUND_AT_CAPACITY_MESSAGE);
  }, 20_000);

  it('emits inbound WebRTC connection before transitioning PeerConnection to Open so connection listeners observe Open', async () => {
    const seller = trackManager(new ConnectionManager(iceConfig));
    const buyer = trackManager(new ConnectionManager(iceConfig));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    let stateAtEmit: ConnectionState | null = null;
    const observedStates: ConnectionState[] = [];
    const inboundPromise = new Promise<PeerConnection>((resolve) => {
      seller.once('connection', (conn) => {
        stateAtEmit = conn.state;
        conn.on('stateChange', (state) => {
          observedStates.push(state);
        });
        resolve(conn);
      });
    });

    const outbound = buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint: { host: '127.0.0.1', port: seller.getListeningPort()! },
      remoteCapabilities: [CONNECTION_CAPABILITY_WEBRTC_V1],
    });

    const inbound = await inboundPromise;
    await Promise.all([waitForOpen(outbound), waitForOpen(inbound)]);
    expect(stateAtEmit).toBe(ConnectionState.Connecting);
    expect(observedStates).toContain(ConnectionState.Open);
    expect(inbound.state).toBe(ConnectionState.Open);
  }, 20_000);
});

describe('connection registration lifecycle', () => {
  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.destroy();
    }
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const manager of managers.splice(0)) {
      manager.closeAll();
      await manager.stopListening();
    }
  });

  it('keeps a synchronous replacement registered when createConnection is called inside connectionStateChange', async () => {
    const seller = trackManager(new ConnectionManager(iceConfig));
    const buyer = trackManager(new ConnectionManager(iceConfig));
    seller.setLocalIdentity(sellerIdentity);
    buyer.setLocalIdentity(buyerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });
    const endpoint = { host: '127.0.0.1', port: seller.getListeningPort()! };

    const first = buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      timeoutMs: 10_000,
      endpoint,
      remoteCapabilities: [CONNECTION_CAPABILITY_TCP_ENC_V1],
    });
    await waitForOpen(first);

    let replacement: PeerConnection | null = null;
    buyer.on('connectionStateChange', (peerId, state) => {
      if (peerId === sellerIdentity.peerId && state === ConnectionState.Closed && !replacement) {
        replacement = buyer.createConnection({
          remotePeerId: sellerIdentity.peerId,
          isInitiator: true,
          timeoutMs: 10_000,
          endpoint,
          remoteCapabilities: [CONNECTION_CAPABILITY_TCP_ENC_V1],
        });
      }
    });

    first.close();
    expect(replacement).not.toBeNull();
    expect(buyer.getConnection(sellerIdentity.peerId)).toBe(replacement);
    await waitForOpen(replacement!);
    expect(buyer.getConnection(sellerIdentity.peerId)).toBe(replacement);
  }, 20_000);
});

describe('webrtc availability', () => {
  it('reports transport support', () => {
    expect(typeof webrtcAvailable).toBe('boolean');
  });
});
