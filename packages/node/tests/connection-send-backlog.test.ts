import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeerConnection, SEND_HIGH_WATER_BYTES, SEND_STALL_TIMEOUT_MS } from '../src/p2p/connection-manager.js';
import { ConnectionState } from '../src/types/connection.js';
import { fakeSocket } from './helpers/fake-socket.js';

const MiB = 1024 * 1024;

function openConnection(socket: unknown): PeerConnection {
  const conn = new PeerConnection({ remotePeerId: 'aa'.repeat(20) as never, isInitiator: false });
  conn.attachRawSocket(socket as never);
  conn.on('error', () => {});
  return conn;
}

describe('connection send backlog', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('lets a sender go on while the peer keeps up', () => {
    const conn = openConnection(fakeSocket(SEND_HIGH_WATER_BYTES));
    expect(conn.whenWritable()).toBeUndefined();
  });

  it('makes a sender wait until the peer has read down to the high-water mark', async () => {
    const socket = fakeSocket(4 * MiB);
    const conn = openConnection(socket);
    let writable = false;
    void conn.whenWritable()!.then(() => { writable = true; });

    socket.writableLength = 2 * MiB;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writable).toBe(false);

    socket.writableLength = SEND_HIGH_WATER_BYTES;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writable).toBe(true);
    expect(conn.state).toBe(ConnectionState.Open);
    expect(conn.whenWritable()).toBeUndefined();
  });

  it('fails a peer that reads nothing, and releases the sender', async () => {
    const conn = openConnection(fakeSocket(4 * MiB));
    let writable = false;
    void conn.whenWritable()!.then(() => { writable = true; });

    await vi.advanceTimersByTimeAsync(SEND_STALL_TIMEOUT_MS - 1_000);
    expect(conn.state).toBe(ConnectionState.Open);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(conn.state).toBe(ConnectionState.Failed);
    expect(conn.failureReason?.message).toMatch(/stopped reading/);
    expect(writable).toBe(true);
  });

  it('keeps a slow peer that is still reading', async () => {
    const socket = fakeSocket(64 * MiB);
    const conn = openConnection(socket);
    void conn.whenWritable();

    for (let elapsed = 0; elapsed < SEND_STALL_TIMEOUT_MS * 3; elapsed += 10_000) {
      socket.writableLength -= 1024;
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(conn.state).toBe(ConnectionState.Open);
  });

  it('watches a backlog no sender waits on', async () => {
    const socket = fakeSocket(0);
    const conn = openConnection(socket);
    conn.send(new Uint8Array(8));
    socket.writableLength = 4 * MiB;
    conn.send(new Uint8Array(8));

    await vi.advanceTimersByTimeAsync(SEND_STALL_TIMEOUT_MS + 1_000);
    expect(conn.state).toBe(ConnectionState.Failed);
  });

  it('refuses to queue more behind a socket that holds too much', () => {
    const socket = fakeSocket(257 * MiB);
    const conn = openConnection(socket);
    expect(() => conn.send(new Uint8Array(8))).toThrow(/not draining/);
    expect(socket.written).toBe(0);
    expect(conn.state).toBe(ConnectionState.Failed);
  });
});

describe('whenFlushed', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('says at once that nothing is left unsent', async () => {
    await expect(openConnection(fakeSocket(0)).whenFlushed()).resolves.toBe(true);
  });

  it('waits until the transport has sent everything, not just down to the high-water mark', async () => {
    const socket = fakeSocket(4 * MiB);
    const conn = openConnection(socket);
    let flushed: boolean | null = null;
    void conn.whenFlushed().then((value) => { flushed = value; });
    socket.writableLength = 1024;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flushed).toBeNull();
    socket.writableLength = 0;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flushed).toBe(true);
  });

  it('settles on what was sent before the call, whatever is sent after it keeps the transport busy', async () => {
    const socket = fakeSocket(0);
    const conn = openConnection(socket);
    // One response's end goes out behind 1 KiB already queued...
    conn.send(new Uint8Array(1024));
    socket.writableLength = 1024;
    let flushed: boolean | null = null;
    void conn.whenFlushed().then((value) => { flushed = value; });
    // ...then another response keeps adding behind it, so the transport never empties.
    for (let i = 0; i < 5; i++) {
      conn.send(new Uint8Array(4096));
      socket.writableLength += 4096;
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(flushed).toBeNull();
    // The first 1 KiB left; only the later response's bytes remain.
    socket.writableLength = 5 * 4096;
    await vi.advanceTimersByTimeAsync(200);
    expect(flushed).toBe(true);
  });

  it('says at once that the data left when the connection ends right after it, and not when a write failed', async () => {
    for (const writeFails of [false, true]) {
      const socket = fakeSocket(0);
      let written: ((err?: Error) => void) | undefined;
      Object.assign(socket, { write: (_data: Uint8Array, done?: (err?: Error) => void) => { written = done; socket.writableLength = 1024; return true; } });
      const conn = openConnection(socket);
      conn.on('error', () => {});
      conn.send(new Uint8Array(1024));
      const flushed = conn.whenFlushed();
      // Either way the socket holds nothing any more.
      socket.writableLength = 0;
      written?.(writeFails ? new Error('ECONNRESET') : undefined);
      socket.emit('error', new Error('ECONNRESET'));
      // No timer has run.
      await expect(flushed).resolves.toBe(!writeFails);
    }
  });

  it('says false when the connection ends before its data left, or the peer stops reading it', async () => {
    const socket = fakeSocket(1024);
    const conn = openConnection(socket);
    const closing = conn.whenFlushed();
    conn.close();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(closing).resolves.toBe(false);
    await expect(conn.whenFlushed()).resolves.toBe(false);

    const stalled = openConnection(fakeSocket(1024)).whenFlushed();
    await vi.advanceTimersByTimeAsync(SEND_STALL_TIMEOUT_MS + 1_000);
    await expect(stalled).resolves.toBe(false);
  });
});

describe('trySend', () => {
  it('sends like send', () => {
    const socket = fakeSocket();
    const conn = openConnection(socket);
    expect(conn.trySend(new Uint8Array(8))).toBe(true);
    expect(socket.written).toBe(8);
  });

  it('returns false instead of throwing when the socket is no longer writable', () => {
    const socket = fakeSocket();
    const conn = openConnection(socket);
    socket.writable = false;
    expect(conn.trySend(new Uint8Array(8))).toBe(false);
    expect(conn.state).toBe(ConnectionState.Failed);
  });
});
