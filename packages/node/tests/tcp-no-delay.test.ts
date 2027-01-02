import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionManager, PeerConnection } from '../src/p2p/connection-manager.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { CONNECTION_CAPABILITY_TCP_ENC_V1 } from '../src/types/protocol.js';
import { ConnectionState } from '../src/types/connection.js';
import type { PeerId } from '../src/types/peer.js';
import { fakeSocket } from './helpers/fake-socket.js';

const sellerIdentity = identityFromPrivateKeyHex('11'.repeat(32));
const buyerIdentity = identityFromPrivateKeyHex('22'.repeat(32));
const managers: ConnectionManager[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const manager of managers.splice(0)) {
    manager.closeAll();
    await manager.stopListening();
  }
});

function opened(conn: PeerConnection): Promise<void> {
  return new Promise((resolve, reject) => {
    if (conn.state === ConnectionState.Open) return resolve();
    conn.on('stateChange', (state) => {
      if (state === ConnectionState.Open) resolve();
      if (state === ConnectionState.Failed || state === ConnectionState.Closed) reject(conn.failureReason ?? new Error(state));
    });
  });
}

/** The sockets no-delay is turned on for from now on. */
function recordNoDelay(): net.Socket[] {
  const sockets: net.Socket[] = [];
  const original = net.Socket.prototype.setNoDelay;
  vi.spyOn(net.Socket.prototype, 'setNoDelay').mockImplementation(function (this: net.Socket, noDelay?: boolean) {
    if (noDelay !== false) sockets.push(this);
    return original.call(this, noDelay);
  });
  return sockets;
}

describe('TCP peer sockets disable Nagle', () => {
  it('attachRawSocket turns on no-delay', () => {
    const socket = fakeSocket();
    const conn = new PeerConnection({ remotePeerId: 'a'.repeat(40) as PeerId, isInitiator: true });
    conn.attachRawSocket(socket as never);
    expect(socket.noDelay).toBe(true);
    conn.close();
  });

  it('sets no-delay on an inbound socket before its handshake', async () => {
    const noDelaySockets = recordNoDelay();
    const seller = new ConnectionManager();
    managers.push(seller);
    seller.setLocalIdentity(sellerIdentity);
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });
    const client = net.connect({ host: '127.0.0.1', port: seller.getListeningPort()! });
    try {
      const pending = (seller as unknown as { _pendingInboundSockets: Set<net.Socket> })._pendingInboundSockets;
      await vi.waitFor(() => expect(pending.size).toBe(1));
      expect(noDelaySockets).toEqual([...pending]);
    } finally {
      client.destroy();
    }
  });

  it.each([
    ['encrypted', [CONNECTION_CAPABILITY_TCP_ENC_V1]],
    ['plaintext', []],
  ])('sets no-delay on both ends of an open %s TCP connection', async (_name, remoteCapabilities) => {
    const noDelaySockets = recordNoDelay();
    const dial = vi.spyOn(net, 'connect');

    const seller = new ConnectionManager();
    managers.push(seller);
    seller.setLocalIdentity(sellerIdentity);
    seller.setMetadataProvider(() => ({ peerId: sellerIdentity.peerId }) as never);
    const inbound = new Promise<PeerConnection>((resolve) => seller.once('connection', resolve));
    await seller.startListening({ peerId: sellerIdentity.peerId, host: '127.0.0.1', port: 0 });

    const buyer = new ConnectionManager(undefined, { allowPrivateAddresses: true });
    managers.push(buyer);
    buyer.setLocalIdentity(buyerIdentity);
    const outbound = buyer.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      endpoint: { host: '127.0.0.1', port: seller.getListeningPort()! },
      remoteCapabilities,
    });
    outbound.on('error', () => {});
    await opened(outbound);
    const sellerConn = await inbound;
    await opened(sellerConn);

    const buyerSocket = (outbound as unknown as { _rawSocket: net.Socket })._rawSocket;
    const sellerSocket = (sellerConn as unknown as { _rawSocket: net.Socket })._rawSocket;
    expect(buyerSocket).toBeInstanceOf(net.Socket);
    expect(sellerSocket).toBeInstanceOf(net.Socket);
    // Already for the handshake, not only once the connection is open.
    expect(dial).toHaveBeenCalledWith(expect.objectContaining({ noDelay: true }));
    expect(noDelaySockets).toContain(buyerSocket);
    expect(noDelaySockets).toContain(sellerSocket);
  });
});
