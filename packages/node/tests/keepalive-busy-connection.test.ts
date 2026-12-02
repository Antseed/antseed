import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { AntseedNode } from '../src/node.js';
import { PeerConnection } from '../src/p2p/connection-manager.js';
import { encodeFrame } from '../src/p2p/message-protocol.js';
import { ConnectionState } from '../src/types/connection.js';
import type { PeerId } from '../src/types/peer.js';
import { MessageType } from '../src/types/protocol.js';

const MiB = 1024 * 1024;
const SELLER = 'a'.repeat(40) as PeerId;

/** A plaintext TCP socket whose unsent bytes (`writableLength`) the test sets. */
function fakeSocket() {
  const socket = Object.assign(new EventEmitter(), {
    writableLength: 0,
    writable: true,
    destroyed: false,
    setKeepAlive: () => {},
    write: () => true,
    end: () => {},
    destroy: () => { socket.destroyed = true; },
    removeAllListeners: () => socket,
  });
  return socket;
}

/** A buyer node's outbound connection to a seller, wired as the node wires it (keepalive included). */
function buyerConnection() {
  const node = new AntseedNode({ role: 'buyer' });
  const socket = fakeSocket();
  const conn = new PeerConnection({ remotePeerId: SELLER, isInitiator: true });
  conn.attachRawSocket(socket as never);
  conn.on('error', () => {});
  (node as any)._wireConnection(conn, SELLER);
  return { conn, socket };
}

describe('buyer keepalive on a busy connection', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps a connection whose large upload the seller is still reading', async () => {
    const { conn, socket } = buyerConnection();
    // A 64 MiB request body is queued at once; every later Ping waits behind it,
    // so no Pong can come back until the seller has read the whole upload.
    socket.writableLength = 64 * MiB;
    for (let elapsed = 0; elapsed < 60_000; elapsed += 1_000) {
      socket.writableLength -= 512 * 1024; // the seller reads ~4 Mbit/s
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(conn.failureReason?.message).toBeUndefined();
    expect(conn.state).toBe(ConnectionState.Open);
  });

  it('keeps a connection while a large response frame is still arriving', async () => {
    const { conn, socket } = buyerConnection();
    // One 12 MiB response frame (a buffered image answer); the seller's Pong is behind it.
    const frame = encodeFrame({ type: MessageType.HttpResponse, messageId: 1, payload: new Uint8Array(12 * MiB) });
    const perSecond = Math.ceil(frame.length / 60);
    for (let offset = 0; offset < frame.length - perSecond; offset += perSecond) {
      socket.emit('data', Buffer.from(frame.subarray(offset, offset + perSecond)));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(conn.failureReason?.message).toBeUndefined();
    expect(conn.state).toBe(ConnectionState.Open);
  });

  it('still fails a seller that reads nothing and sends nothing', async () => {
    const { conn, socket } = buyerConnection();
    // Queued bytes that never drain, and no inbound traffic: the peer is gone.
    socket.writableLength = 8 * MiB;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(conn.failureReason?.message).toBe('Keepalive timeout');
  });
});
