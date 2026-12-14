import { describe, expect, it } from 'vitest';
import { PeerConnection } from '../src/p2p/connection-manager.js';
import { ConnectionState } from '../src/types/connection.js';

/**
 * A data channel whose send reports queued (false) while `buffered` bytes wait;
 * `deliver` hands it a message from the peer.
 */
function fakeChannel(buffered: () => number) {
  const sent: Uint8Array[] = [];
  let deliver: (msg: string | Buffer) => void = () => {};
  const channel = {
    onOpen: () => {}, onClosed: () => {}, onError: () => {},
    onMessage: (handler: (msg: string | Buffer) => void) => { deliver = handler; },
    isOpen: () => true,
    sendMessageBinary: (data: Uint8Array) => { sent.push(data); return false; },
    bufferedAmount: buffered,
    maxMessageSize: () => 262_144,
    close: () => {},
  };
  return { channel, sent, deliver: (msg: string | Buffer) => deliver(msg) };
}

function openConnection(channel: unknown): PeerConnection {
  const conn = new PeerConnection({ remotePeerId: 'aa'.repeat(20) as never, isInitiator: true });
  conn.attachDataChannel(channel as never);
  conn.setState(ConnectionState.Open);
  return conn;
}

describe('data channel send', () => {
  it("reports the channel's largest message, and none for a connection without a channel", () => {
    expect(openConnection(fakeChannel(() => 0).channel).maxMessageBytes).toBe(262_144);
    expect(new PeerConnection({ remotePeerId: 'aa'.repeat(20) as never, isInitiator: true }).maxMessageBytes).toBeNull();
  });

  it('keeps the connection open when a send is queued behind earlier data', () => {
    const { channel, sent } = fakeChannel(() => 3 * 1024 * 1024);
    const conn = openConnection(channel);
    for (let i = 0; i < 200; i += 1) conn.send(new Uint8Array(8 * 1024));
    expect(sent).toHaveLength(200);
    expect(conn.state).toBe(ConnectionState.Open);
  });

  it('fails the connection when the channel stops draining', () => {
    const { channel } = fakeChannel(() => 65 * 1024 * 1024);
    const conn = openConnection(channel);
    conn.on('error', () => {});
    expect(() => conn.send(new Uint8Array(8))).toThrow(/not draining/);
    expect(conn.state).toBe(ConnectionState.Failed);
  });
});

describe('data channel receive', () => {
  it('counts the bytes of each message as received', () => {
    const { channel, deliver } = fakeChannel(() => 0);
    const conn = openConnection(channel);
    deliver(Buffer.alloc(1_000));
    deliver('ğ');
    expect(conn.receivedBytes).toBe(1_002);
  });
});
