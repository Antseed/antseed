import net from 'node:net';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DHTNode, PeerLookup } from '@antseed/node/discovery';
import { toPeerId, type PeerMetadata } from '@antseed/node';
import { RelayServer } from './server.js';
import { SellerCache } from './seller-cache.js';

const PRIVATE_ADVERTISED_PEER = '11'.repeat(20);
const LOOPBACK_ADVERTISED_PEER = '22'.repeat(20);
const LOCALHOST_ADVERTISED_PEER = '33'.repeat(20);
const REBIND_ADVERTISED_PEER = '44'.repeat(20);
const MISSING_ADVERTISED_PEER = '55'.repeat(20);
const PUBLIC_ADVERTISED_PEER = '66'.repeat(20);

function makeMetadata(peerId: string, publicAddress?: string): PeerMetadata {
  return {
    peerId: toPeerId(peerId),
    version: 20,
    ...(publicAddress !== undefined ? { publicAddress } : {}),
    providers: [],
    region: 'us-east',
    timestamp: Date.now(),
    signature: '0xdeadbeef',
  };
}

function expectUpgradeRejected(url: string, status: number, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`timed out waiting for HTTP ${status} rejection (${label})`));
    }, 2_000);
    ws.once('open', () => {
      clearTimeout(timer);
      ws.terminate();
      reject(new Error(`expected HTTP ${status} rejection (${label}), but WebSocket opened`));
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      try {
        expect(err.message, label).toContain(String(status));
        resolve();
      } catch (assertionError) {
        reject(assertionError);
      }
    });
  });
}

describe('SellerCache DHT signaling isolation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not fall back to DHT-observed endpoints when advertised publicAddress is blocked or absent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch call'));
    vi.spyOn(DHTNode.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(DHTNode.prototype, 'stop').mockResolvedValue(undefined);
    vi.spyOn(PeerLookup.prototype, 'findAllExhaustive').mockResolvedValue([
      { host: '203.0.113.10', port: 7001, metadata: makeMetadata(PRIVATE_ADVERTISED_PEER, '192.168.1.50:6882') },
      { host: '203.0.113.11', port: 7002, metadata: makeMetadata(LOOPBACK_ADVERTISED_PEER, '127.0.0.1:6882') },
      { host: '203.0.113.12', port: 7003, metadata: makeMetadata(LOCALHOST_ADVERTISED_PEER, 'localhost:6882') },
      { host: '203.0.113.13', port: 7004, metadata: makeMetadata(REBIND_ADVERTISED_PEER, 'split-horizon.seller.example:6882') },
      { host: '203.0.113.14', port: 7005, metadata: makeMetadata(MISSING_ADVERTISED_PEER) },
      { host: '203.0.113.15', port: 7006, metadata: makeMetadata(PUBLIC_ADVERTISED_PEER, '198.51.100.20:6882') },
    ]);

    const cache = new SellerCache({
      dht: true,
      pollIntervalMs: 60_000,
      staticSellers: [],
    });
    await cache.poll();

    expect(cache.resolve(PRIVATE_ADVERTISED_PEER)).toEqual({
      host: '192.168.1.50',
      port: 6882,
      trusted: false,
    });
    expect(cache.resolve(LOOPBACK_ADVERTISED_PEER)).toEqual({
      host: '127.0.0.1',
      port: 6882,
      trusted: false,
    });
    expect(cache.resolve(LOCALHOST_ADVERTISED_PEER)).toEqual({
      host: 'localhost',
      port: 6882,
      trusted: false,
    });
    expect(cache.resolve(REBIND_ADVERTISED_PEER)).toEqual({
      host: 'split-horizon.seller.example',
      port: 6882,
      trusted: false,
    });
    expect(cache.resolve(MISSING_ADVERTISED_PEER)).toBeNull();
    expect(cache.resolve(PUBLIC_ADVERTISED_PEER)).toEqual({
      host: '198.51.100.20',
      port: 6882,
      trusted: false,
    });

    const snapshot = cache.snapshot();
    const privateEntry = snapshot.peers.find((peer) => peer.peerId === PRIVATE_ADVERTISED_PEER);
    expect(privateEntry?.publicAddress).toBe('192.168.1.50:6882');
    expect(privateEntry?.signature).toBe('0xdeadbeef');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed in RelayServer without dialing DHT-observed endpoints when advertised literal or DNS is blocked', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch call'));
    vi.spyOn(DHTNode.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(DHTNode.prototype, 'stop').mockResolvedValue(undefined);
    vi.spyOn(PeerLookup.prototype, 'findAllExhaustive').mockResolvedValue([
      { host: '203.0.113.10', port: 7001, metadata: makeMetadata(PRIVATE_ADVERTISED_PEER, '192.168.1.50:6882') },
      { host: '203.0.113.11', port: 7002, metadata: makeMetadata(LOOPBACK_ADVERTISED_PEER, '127.0.0.1:6882') },
      { host: '203.0.113.12', port: 7003, metadata: makeMetadata(LOCALHOST_ADVERTISED_PEER, 'localhost:6882') },
      { host: '203.0.113.13', port: 7004, metadata: makeMetadata(REBIND_ADVERTISED_PEER, 'split-horizon.seller.example:6882') },
      { host: '203.0.113.14', port: 7005, metadata: makeMetadata(MISSING_ADVERTISED_PEER) },
    ]);

    const cache = new SellerCache({
      dht: true,
      pollIntervalMs: 60_000,
      staticSellers: [],
    });
    await cache.poll();

    const lookupSpy = vi.fn(async () => [{ address: '127.0.0.1', family: 4 as const }]);
    const relay = new RelayServer(cache, {
      port: 0,
      maxBridgesPerIp: 4,
      tcpConnectTimeoutMs: 2_000,
      idleTimeoutMs: 60_000,
      lookupFn: lookupSpy,
    });
    await relay.start();
    const relayPort = relay.address().port;

    const realConnect = net.connect.bind(net);
    const dialedTargets: Array<{ host: string; port: number }> = [];
    vi.spyOn(net, 'connect').mockImplementation(((options: net.NetConnectOpts) => {
      const tcpOpts = options as net.TcpNetConnectOpts;
      const host = String(tcpOpts.host ?? '');
      const port = Number(tcpOpts.port ?? 0);
      if (port !== relayPort) {
        dialedTargets.push({ host, port });
        if (host.startsWith('203.0.113.')) {
          const fakeSocket = new net.Socket();
          queueMicrotask(() => fakeSocket.destroy(new Error(`unexpected DHT fallback dial to ${host}:${port}`)));
          return fakeSocket;
        }
      }
      return realConnect(options as never);
    }) as typeof net.connect);

    try {
      for (const peerId of [PRIVATE_ADVERTISED_PEER, LOOPBACK_ADVERTISED_PEER, LOCALHOST_ADVERTISED_PEER]) {
        await expectUpgradeRejected(`ws://127.0.0.1:${relayPort}/bridge/${peerId}`, 403, peerId);
      }

      await expectUpgradeRejected(
        `ws://127.0.0.1:${relayPort}/bridge/${MISSING_ADVERTISED_PEER}`,
        404,
        MISSING_ADVERTISED_PEER,
      );
      expect(dialedTargets).toEqual([]);

      const rebindClose = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/bridge/${REBIND_ADVERTISED_PEER}`);
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error('timed out waiting for DNS-rebind bridge close'));
        }, 2_000);
        ws.once('close', (code, reason) => {
          clearTimeout(timer);
          resolve({ code, reason: reason.toString() });
        });
        ws.once('error', (err) => {
          clearTimeout(timer);
          ws.terminate();
          reject(err);
        });
      });
      expect(rebindClose.code).toBe(1011);
      expect(rebindClose.reason).toContain('resolved to blocked address 127.0.0.1');
      expect(lookupSpy).toHaveBeenCalledWith('split-horizon.seller.example', { all: true });
      expect(dialedTargets).toEqual([
        { host: 'split-horizon.seller.example', port: 6882 },
      ]);

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await relay.stop();
    }
  });
});
