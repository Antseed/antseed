import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuyerIdentityContext } from '../src/buyer-identity-context.js';
import { AntseedNode } from '../src/node.js';
import { PeerConnection } from '../src/p2p/connection-manager.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { encodeFrame } from '../src/p2p/message-protocol.js';
import { FrameDecryptor, FrameEncryptor, type TransportCrypto } from '../src/p2p/secure-channel.js';
import { ConnectionState } from '../src/types/connection.js';
import type { PeerId } from '../src/types/peer.js';
import { MessageType } from '../src/types/protocol.js';
import { fakeSocket } from './helpers/fake-socket.js';

const MiB = 1024 * 1024;
const SELLER = 'a'.repeat(40) as PeerId;

/** One 12 MiB response frame, as a seller sends a buffered image answer; its Pong is behind it. */
function largeResponse(): Uint8Array {
  return encodeFrame({ type: MessageType.HttpResponse, messageId: 1, payload: new Uint8Array(12 * MiB) });
}

/** Crypto for a buyer connection that decrypts with `recvKey`. */
function buyerCrypto(recvKey: Buffer): TransportCrypto {
  return { encryptor: new FrameEncryptor(randomBytes(32)), decryptor: new FrameDecryptor(recvKey), channelBinding: randomBytes(32) };
}

type Wire = (conn: PeerConnection, peerId: PeerId) => void;

/** The two places a buyer wires its outbound connection to a seller, keepalive included. */
const wirings: Array<[string, () => Wire]> = [
  ['buyer node', () => {
    const node = new AntseedNode({ role: 'buyer' });
    return (conn, peerId) => node['_wireConnection'](conn, peerId);
  }],
  ['named buyer identity', () => {
    const Context = BuyerIdentityContext as unknown as new (options: unknown, connections: unknown) => BuyerIdentityContext;
    const context = new Context({
      name: 'second',
      identity: identityFromPrivateKeyHex('22'.repeat(32)),
      paymentConfig: null,
      freeUsage: null,
      requestHandler: {},
      shared: {},
      emit: () => {},
    }, {});
    return (conn, peerId) => context['_wireConnection'](conn, peerId);
  }],
];

/** Slices `bytes` into 60 parts, one per second; the last part is withheld, so a frame stays incomplete. */
function slicesForAMinute(bytes: Uint8Array): Uint8Array[] {
  const perSecond = Math.ceil(bytes.length / 60);
  const slices: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length - perSecond; offset += perSecond) {
    slices.push(bytes.subarray(offset, offset + perSecond));
  }
  return slices;
}

describe.each(wirings)('keepalive of a %s on a busy connection', (_name, makeWire) => {
  /** Wires `socket` as an outbound connection to a seller. */
  function buyerConnection(socket: unknown, crypto?: TransportCrypto) {
    const conn = new PeerConnection({ remotePeerId: SELLER, isInitiator: true });
    conn.attachRawSocket(socket as never, undefined, crypto);
    conn.on('error', () => {});
    makeWire()(conn, SELLER);
    return conn;
  }

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps a connection while a large response frame is still arriving', async () => {
    const socket = fakeSocket();
    const conn = buyerConnection(socket);
    for (const slice of slicesForAMinute(largeResponse())) {
      socket.emit('data', Buffer.from(slice));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(conn.failureReason?.message).toBeUndefined();
    expect(conn.state).toBe(ConnectionState.Open);
  });

  it('keeps an encrypted connection while a large response record is still arriving', async () => {
    const key = randomBytes(32);
    const socket = fakeSocket();
    const conn = buyerConnection(socket, buyerCrypto(key));
    // The record is decrypted only once all of it is in, so no message is delivered for a minute.
    for (const slice of slicesForAMinute(new FrameEncryptor(key).encrypt(largeResponse()))) {
      socket.emit('data', Buffer.from(slice));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(conn.failureReason?.message).toBeUndefined();
    expect(conn.state).toBe(ConnectionState.Open);
  });

  it('keeps an encrypted TCP connection while a large response record is still arriving', async () => {
    const key = randomBytes(32);
    let seller: net.Socket | undefined;
    const server = net.createServer((socket) => { seller = socket; });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    const socket = net.connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    while (!seller) await new Promise((resolve) => setImmediate(resolve));
    try {
      const conn = buyerConnection(socket, buyerCrypto(key));
      for (const slice of slicesForAMinute(new FrameEncryptor(key).encrypt(largeResponse()))) {
        const target = conn.receivedBytes + slice.length;
        seller.write(slice);
        while (conn.receivedBytes < target && conn.state === ConnectionState.Open) await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(conn.failureReason?.message).toBeUndefined();
      expect(conn.state).toBe(ConnectionState.Open);
      conn.close();
    } finally {
      seller.destroy();
      socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('still fails a seller that sends nothing while the buyer keeps sending', async () => {
    const socket = fakeSocket();
    const conn = buyerConnection(socket);
    // Requests leave the buyer, but nothing comes back: the seller is gone.
    for (let elapsed = 0; elapsed < 60_000 && conn.state === ConnectionState.Open; elapsed += 1_000) {
      conn.send(new Uint8Array(4 * 1024));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(conn.failureReason?.message).toBe('Keepalive timeout');
  });
});

describe('received bytes of a connection', () => {
  it('counts bytes from a data channel as received', () => {
    let deliver: (msg: string | Buffer) => void = () => {};
    const channel = {
      onOpen: () => {}, onClosed: () => {}, onError: () => {},
      onMessage: (handler: (msg: string | Buffer) => void) => { deliver = handler; },
      isOpen: () => true,
    };
    const conn = new PeerConnection({ remotePeerId: SELLER, isInitiator: true });
    conn.attachDataChannel(channel as never);
    deliver(Buffer.alloc(1_000));
    deliver('ğ');
    expect(conn.receivedBytes).toBe(1_002);
  });
});
