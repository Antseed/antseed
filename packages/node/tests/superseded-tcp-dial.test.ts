import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionManager } from '../src/p2p/connection-manager.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { ConnectionState } from '../src/types/connection.js';

const buyerIdentity = identityFromPrivateKeyHex('22'.repeat(32));
const sellerIdentity = identityFromPrivateKeyHex('11'.repeat(32));

/** A TCP socket that is still connecting: it connects only when the test says so. */
class PendingSocket extends EventEmitter {
  destroyed = false;
  readonly writes: string[] = [];
  remoteAddress = '203.0.113.20';
  write(chunk: string | Uint8Array): boolean {
    this.writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
  setKeepAlive(): this { return this; }
  setNoDelay(): this { return this; }
}

describe('ConnectionManager: a TCP dial that ends before its socket connects', () => {
  const managers: ConnectionManager[] = [];
  afterEach(() => {
    for (const manager of managers.splice(0)) manager.closeAll();
    vi.restoreAllMocks();
  });

  function dial(): { conn: ReturnType<ConnectionManager['createConnection']>; socket: PendingSocket } {
    const manager = new ConnectionManager(undefined, { allowPrivateAddresses: true });
    managers.push(manager);
    manager.setLocalIdentity(buyerIdentity);
    const socket = new PendingSocket();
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

  it('destroys the pending socket when the connection is closed, and sends no intro if it connects later', () => {
    const { conn, socket } = dial();
    expect(conn.state).toBe(ConnectionState.Connecting);

    conn.close();
    expect(socket.destroyed).toBe(true);

    socket.emit('connect');
    expect(socket.writes).toEqual([]);
  });

  it('destroys the pending socket when the connection fails', () => {
    const { conn, socket } = dial();

    conn.fail(new Error('superseded by a newer dial'));
    expect(socket.destroyed).toBe(true);

    socket.emit('connect');
    expect(socket.writes).toEqual([]);
  });

  it('still sends the intro and opens over a socket that connects while its connection is connecting', () => {
    const { conn, socket } = dial();

    socket.emit('connect');
    expect(socket.destroyed).toBe(false);
    expect(socket.writes).toHaveLength(1);
    expect(JSON.parse(socket.writes[0]!)).toMatchObject({ type: 'intro' });
    // A peer without the encrypted transport capability gets the plaintext path, which opens on the intro.
    expect(conn.state).toBe(ConnectionState.Open);
  });
});
