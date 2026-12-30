import type { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionManager, type PeerConnection } from '../src/p2p/connection-manager.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { ConnectionState } from '../src/types/connection.js';
import { fakeSocket } from './helpers/fake-socket.js';

const buyerIdentity = identityFromPrivateKeyHex('22'.repeat(32));
const sellerIdentity = identityFromPrivateKeyHex('11'.repeat(32));

describe('ConnectionManager: a TCP dial that ends before its socket connects', () => {
  const managers: ConnectionManager[] = [];
  afterEach(() => {
    for (const manager of managers.splice(0)) manager.closeAll();
    vi.restoreAllMocks();
  });

  /** A dial whose socket connects only when the test emits `connect`. */
  function dial() {
    const manager = new ConnectionManager(undefined, { allowPrivateAddresses: true });
    managers.push(manager);
    manager.setLocalIdentity(buyerIdentity);
    const socket = fakeSocket();
    vi.spyOn(manager as unknown as { _connectOutboundSocket: () => Socket }, '_connectOutboundSocket')
      .mockReturnValue(socket as unknown as Socket);
    const conn = manager.createConnection({
      remotePeerId: sellerIdentity.peerId,
      isInitiator: true,
      endpoint: { host: '203.0.113.20', port: 6882 },
    });
    conn.on('error', () => {});
    return { conn, socket };
  }

  it.each<[string, (conn: PeerConnection) => void]>([
    ['is closed', (conn) => conn.close()],
    ['fails', (conn) => conn.fail(new Error('superseded by a newer dial'))],
  ])('destroys the pending socket when the connection %s', (_case, end) => {
    const { conn, socket } = dial();
    expect(conn.state).toBe(ConnectionState.Connecting);

    end(conn);
    expect(socket.destroyed).toBe(true);
  });

  it('still sends the intro and opens over a socket that connects while its connection is connecting', () => {
    const { conn, socket } = dial();
    const write = vi.spyOn(socket, 'write');

    socket.emit('connect');
    expect(socket.destroyed).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toMatchObject({ type: 'intro' });
    // A peer without the encrypted transport capability gets the plaintext path, which opens on the intro.
    expect(conn.state).toBe(ConnectionState.Open);
  });
});
