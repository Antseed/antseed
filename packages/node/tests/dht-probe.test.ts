import { EventEmitter } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DHT_CONFIG,
  DHTNode,
  isPublicIP,
  isPublicProbeIP,
  pickKnownNodes,
  type DHTNodeConfig,
} from '../src/discovery/dht-node.js';
import { AntseedNode } from '../src/node.js';
import { toPeerId } from '../src/types/peer.js';

const nodes: DHTNode[] = [];

async function startNode(id: string, overrides: Partial<DHTNodeConfig> = {}): Promise<DHTNode> {
  const node = new DHTNode({
    ...DEFAULT_DHT_CONFIG,
    peerId: toPeerId(id.repeat(40)),
    port: 0,
    operationTimeoutMs: 1_000,
    allowPrivateIPs: true,
    bootstrapNodes: [],
    ...overrides,
  });
  nodes.push(node);
  await node.start();
  return node;
}

const local = (node: DHTNode) => ({ host: '127.0.0.1', port: node.getPort() });

afterEach(async () => {
  await Promise.all(nodes.splice(0).map((node) => node.stop()));
});

describe('DHTNode.probeReachability', () => {
  it('returns online on first valid pong from a live routing-table node', async () => {
    const bootstrap = await startNode('a');
    const buyer = await startNode('b', { bootstrapNodes: [local(bootstrap)] });
    await vi.waitFor(() => expect(buyer.getNodeCount()).toBeGreaterThanOrEqual(1), { timeout: 3_000 });

    const result = await buyer.probeReachability({ timeoutMs: 2_000, sampleSize: 4 });
    expect(result).toBe('online');
  }, 10_000);

  it('returns offline within timeoutMs when all routing-table nodes fail or time out', async () => {
    const bootstrap = await startNode('a');
    const buyer = await startNode('b', { bootstrapNodes: [local(bootstrap)] });
    await vi.waitFor(() => expect(buyer.getNodeCount()).toBeGreaterThanOrEqual(1), { timeout: 3_000 });

    await bootstrap.stop();
    const started = Date.now();
    const result = await buyer.probeReachability({ timeoutMs: 250, sampleSize: 4 });
    expect(result).toBe('offline');
    expect(Date.now() - started).toBeLessThan(1_500);
  }, 10_000);

  it('returns indeterminate when the routing table is empty (UDP blocked or no DHT peers)', async () => {
    const isolated = await startNode('c');
    expect(isolated.getNodeCount()).toBe(0);

    const result = await isolated.probeReachability({ timeoutMs: 250 });
    expect(result).toBe('indeterminate');
  }, 10_000);

  it('skips excludeHost and returns indeterminate when only the excluded host is in the table', async () => {
    const bootstrap = await startNode('a');
    const buyer = await startNode('b', { bootstrapNodes: [local(bootstrap)] });
    await vi.waitFor(() => expect(buyer.getNodeCount()).toBeGreaterThanOrEqual(1), { timeout: 3_000 });

    const result = await buyer.probeReachability({
      timeoutMs: 250,
      excludeHost: '127.0.0.1',
    });
    expect(result).toBe('indeterminate');
  }, 10_000);

  it('resolves indeterminate cleanly without leaking timers when stop() runs mid-probe', async () => {
    const buyer = await startNode('d');
    // Destroy the real DHT socket/timers before installing the silent fake.
    await new Promise<void>((resolve) => (buyer as any).dht.destroy(() => resolve()));
    const fakeDht = {
      toJSON: () => ({ nodes: [{ host: '198.51.100.10', port: 6881 }] }),
      _sendPing: () => {
        // Never calls back: simulates silent UDP packet drop while stop() runs.
      },
      destroy: (cb?: () => void) => cb?.(),
      nodes: { toArray: () => [{ host: '198.51.100.10', port: 6881 }] },
    };
    (buyer as any).dht = fakeDht;

    const pending = buyer.probeReachability({ timeoutMs: 60_000 });
    expect((buyer as any).activeProbes.size).toBe(1);
    await buyer.stop();
    await expect(pending).resolves.toBe('indeterminate');
    expect((buyer as any).activeProbes.size).toBe(0);
  }, 10_000);

  it('ignores local/private DHT nodes when publicOnly is true', async () => {
    const bootstrap = await startNode('a');
    const buyer = await startNode('b', { bootstrapNodes: [local(bootstrap)] });
    await vi.waitFor(() => expect(buyer.getNodeCount()).toBeGreaterThanOrEqual(1), { timeout: 3_000 });

    // Local loopback DHT node answers by default, but is ignored in external-only mode.
    expect(await buyer.probeReachability({ timeoutMs: 250 })).toBe('online');
    expect(await buyer.probeReachability({ timeoutMs: 250, publicOnly: true })).toBe('indeterminate');
  }, 10_000);

  it('AntseedNode.probeConnectivity returns indeterminate when DHT is absent and delegates when present', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    expect(await node.probeConnectivity()).toBe('indeterminate');

    const probeReachability = vi.fn(async () => 'online' as const);
    (node as any)._dht = { probeReachability };
    expect(await node.probeConnectivity({ timeoutMs: 500, excludeHost: '203.0.113.5', publicOnly: true })).toBe('online');
    expect(probeReachability).toHaveBeenCalledWith({ timeoutMs: 500, excludeHost: '203.0.113.5', publicOnly: true });
  });

  it('AntseedNode.probeConnectivity falls back to TCP peers when UDP DHT is offline or indeterminate, treating ECONNREFUSED as indeterminate', async () => {
    const liveServer = createServer();
    const closedServer = createServer();
    await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (liveServer.address() as AddressInfo).port;
    const closedPort = (closedServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));

    try {
      const node = new AntseedNode({ role: 'buyer' });
      const probeReachability = vi.fn(async () => 'offline' as const);
      (node as any)._dht = { probeReachability };

      // Reachable TCP fallback peer proves buyer connectivity even when UDP DHT timed out (with allowPrivateIPs for loopback).
      const online = await node.probeConnectivity({
        timeoutMs: 500,
        excludeHost: '203.0.113.10',
        allowPrivateIPs: true,
        fallbackTcpEndpoints: [{ host: '127.0.0.1', port: livePort }],
      });
      expect(online).toBe('online');
      expect(probeReachability).toHaveBeenCalledWith({ timeoutMs: 500, excludeHost: '203.0.113.10' });

      // A refused port alongside a live port keeps waiting for the live port and resolves online.
      expect(await node.probeConnectivity({
        timeoutMs: 500,
        allowPrivateIPs: true,
        fallbackTcpEndpoints: [
          { host: '127.0.0.1', port: closedPort },
          { host: '127.0.0.1', port: livePort },
        ],
      })).toBe('online');

      // A closed listener alone (ECONNREFUSED) is inconclusive, never a buyer outage.
      expect(await node.probeConnectivity({
        timeoutMs: 500,
        allowPrivateIPs: true,
        fallbackTcpEndpoints: [{ host: '127.0.0.1', port: closedPort }],
      })).toBe('indeterminate');

      // When DHT is empty/indeterminate, TCP fallback still runs and proves online on connect.
      probeReachability.mockResolvedValueOnce('indeterminate');
      expect(await node.probeConnectivity({
        timeoutMs: 500,
        allowPrivateIPs: true,
        fallbackTcpEndpoints: [{ host: '127.0.0.1', port: livePort }],
      })).toBe('online');

      // excludeHost also filters TCP fallback endpoints for direct probeConnectivity callers.
      probeReachability.mockResolvedValueOnce('offline');
      expect(await node.probeConnectivity({
        timeoutMs: 500,
        excludeHost: '127.0.0.1',
        allowPrivateIPs: true,
        fallbackTcpEndpoints: [{ host: '127.0.0.1', port: livePort }],
      })).toBe('indeterminate');
    } finally {
      if (liveServer.listening) {
        await new Promise<void>((resolve) => liveServer.close(() => resolve()));
      }
    }
  });

  it('AntseedNode.probeConnectivity rejects private/hostname TCP targets by default and distinguishes timeout/unreachable from refusal', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;

    try {
      const node = new AntseedNode({ role: 'buyer' });
      const probeReachability = vi.fn(async () => 'offline' as const);
      (node as any)._dht = { probeReachability };

      // Private, loopback, and hostname endpoints are rejected by default (and when publicOnly is true).
      expect(await node.probeConnectivity({
        timeoutMs: 250,
        fallbackTcpEndpoints: [
          { host: '127.0.0.1', port },
          { host: '10.0.0.5', port },
          { host: '192.168.1.5', port },
          { host: 'localhost', port },
        ],
      })).toBe('indeterminate');
      expect(await node.probeConnectivity({
        timeoutMs: 250,
        publicOnly: true,
        allowPrivateIPs: true,
        fallbackTcpEndpoints: [{ host: '127.0.0.1', port }],
      })).toBe('indeterminate');

      // Genuine TCP timeout (or ENETUNREACH) after UDP offline confirms offline,
      // while UDP indeterminate + TCP timeout stays indeterminate.
      const makeHangingSocket = () => {
        const sock = Object.assign(new EventEmitter(), {
          unref: () => sock,
          destroy: () => sock,
        });
        return sock;
      };
      (node as any)._connectTcp = vi.fn(() => makeHangingSocket());

      expect(await node.probeConnectivity({
        timeoutMs: 40,
        publicOnly: true,
        fallbackTcpEndpoints: [{ host: '198.51.100.20', port: 7001 }],
      })).toBe('offline');

      probeReachability.mockResolvedValueOnce('indeterminate');
      expect(await node.probeConnectivity({
        timeoutMs: 40,
        publicOnly: true,
        fallbackTcpEndpoints: [{ host: '198.51.100.20', port: 7001 }],
      })).toBe('indeterminate');
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('AntseedNode.probeConnectivity returns indeterminate when UDP DHT is offline without usable TCP fallback endpoints', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const probeReachability = vi.fn(async () => 'offline' as const);
    (node as any)._dht = { probeReachability };

    expect(await node.probeConnectivity({ timeoutMs: 250 })).toBe('indeterminate');
    expect(await node.probeConnectivity({ timeoutMs: 250, fallbackTcpEndpoints: [] })).toBe('indeterminate');
    expect(await node.probeConnectivity({
      timeoutMs: 250,
      fallbackTcpEndpoints: [{ host: '', port: 0 }],
    })).toBe('indeterminate');
  });

  it('isPublicProbeIP rejects private, loopback, link-local, CGNAT, benchmark, multicast, reserved, and non-IPv4 hosts', () => {
    for (const host of [
      '0.0.0.0', '10.0.0.1', '100.64.0.1', '100.127.255.254', '127.0.0.1',
      '169.254.1.1', '172.16.0.1', '172.31.255.254', '192.168.1.1',
      '198.18.0.1', '198.19.255.254', '224.0.0.1', '255.255.255.255',
      '::1', 'localhost', 'example.com', '203.0.113.999',
    ]) {
      expect(isPublicProbeIP(host), host).toBe(false);
    }
    for (const host of [
      '192.0.2.1', '100.63.255.255', '100.128.0.1',
      '172.15.255.255', '172.32.0.1', '198.51.100.20', '203.0.113.10',
    ]) {
      expect(isPublicProbeIP(host), host).toBe(true);
    }
    // Ordinary discovery helper preserves shared-address (CGNAT) overlay endpoints.
    expect(isPublicIP('100.64.0.1')).toBe(true);
  });

  it('returns indeterminate instead of offline when DHT RPC slots are occupied and pings stay queued, and handles sync error callbacks', async () => {
    const buyer = await startNode('e');
    await new Promise<void>((resolve) => (buyer as any).dht.destroy(() => resolve()));
    const pending: unknown[] = [];
    let sendCalls = 0;
    const fakeDht = {
      toJSON: () => ({ nodes: [{ host: '198.51.100.10', port: 6881 }, { host: '198.51.100.11', port: 6881 }] }),
      _rpc: { concurrency: 16, pending, socket: { inflight: 16 } },
      _sendPing: (node: { host: string; port: number }, cb: (err: Error | null) => void) => {
        sendCalls += 1;
        pending.push([node, { q: 'ping' }, cb]);
      },
      destroy: (cb?: () => void) => cb?.(),
      nodes: { toArray: () => [{ host: '198.51.100.10', port: 6881 }] },
    };
    (buyer as any).dht = fakeDht;

    const result = await buyer.probeReachability({ timeoutMs: 40, publicOnly: true });
    expect(result).toBe('indeterminate');
    expect(sendCalls).toBe(2);
    expect(pending.length).toBe(0);

    // Synchronous error callback on a 1-target sample still counts as dispatched -> 'offline'.
    (buyer as any).dht = {
      toJSON: () => ({ nodes: [{ host: '198.51.100.10', port: 6881 }] }),
      _sendPing: (_node: { host: string; port: number }, cb: (err: Error | null) => void) => {
        cb(new Error('timeout'));
      },
      destroy: (cb?: () => void) => cb?.(),
      nodes: { toArray: () => [{ host: '198.51.100.10', port: 6881 }] },
    };
    expect(await buyer.probeReachability({ timeoutMs: 40, publicOnly: true })).toBe('offline');

    // A ping that was queued at submission and leaves the queue just before the deadline
    // without completing must stay 'indeterminate', not 'offline'.
    const latePending: unknown[] = [];
    (buyer as any).dht = {
      toJSON: () => ({ nodes: [{ host: '198.51.100.10', port: 6881 }] }),
      _rpc: { pending: latePending },
      _sendPing: (node: { host: string; port: number }, cb: (err: Error | null) => void) => {
        latePending.push([node, { q: 'ping' }, cb]);
      },
      destroy: (cb?: () => void) => cb?.(),
      nodes: { toArray: () => [{ host: '198.51.100.10', port: 6881 }] },
    };
    const lateProbe = buyer.probeReachability({ timeoutMs: 50, publicOnly: true });
    setTimeout(() => {
      latePending.shift();
    }, 15);
    expect(await lateProbe).toBe('indeterminate');
  });

  it('treats local TCP socket errors like EMFILE and EACCES as indeterminate while ENETUNREACH confirms offline', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const probeReachability = vi.fn(async () => 'offline' as const);
    (node as any)._dht = { probeReachability };

    const emitSocketError = (code: string) => () => {
      const sock = Object.assign(new EventEmitter(), {
        unref: () => sock,
        destroy: () => sock,
      });
      queueMicrotask(() => {
        sock.emit('error', Object.assign(new Error(code), { code }));
      });
      return sock;
    };

    for (const localErr of ['EMFILE', 'ENFILE', 'EACCES', 'EPERM', 'ECONNREFUSED', 'ECONNRESET']) {
      (node as any)._connectTcp = vi.fn(emitSocketError(localErr));
      expect(await node.probeConnectivity({
        timeoutMs: 100,
        publicOnly: true,
        fallbackTcpEndpoints: [{ host: '198.51.100.20', port: 7001 }],
      }), localErr).toBe('indeterminate');
    }

    for (const netErr of ['ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT']) {
      (node as any)._connectTcp = vi.fn(emitSocketError(netErr));
      expect(await node.probeConnectivity({
        timeoutMs: 100,
        publicOnly: true,
        fallbackTcpEndpoints: [{ host: '198.51.100.20', port: 7001 }],
      }), netErr).toBe('offline');
    }
  });

  it('preserves shared-address (100.64.0.0/10) overlay endpoints for discovery while rejecting them in public probes', async () => {
    const cgnatNode = { host: '100.64.1.5', port: 6881 };
    expect(pickKnownNodes([cgnatNode])).toEqual([cgnatNode]);

    const buyer = await startNode('f');
    await new Promise<void>((resolve) => (buyer as any).dht.destroy(() => resolve()));
    const pinged: string[] = [];
    (buyer as any).dht = {
      toJSON: () => ({ nodes: [cgnatNode] }),
      _sendPing: (target: { host: string }, cb: (err: Error | null) => void) => {
        pinged.push(target.host);
        cb(new Error('timeout'));
      },
      destroy: (cb?: () => void) => cb?.(),
      nodes: { toArray: () => [cgnatNode] },
    };

    expect(await buyer.probeReachability({ timeoutMs: 40, publicOnly: true })).toBe('indeterminate');
    expect(pinged).toEqual([]);

    const node = new AntseedNode({ role: 'buyer' });
    (node as any)._dht = { probeReachability: vi.fn(async () => 'offline' as const) };
    const connectSpy = vi.fn();
    (node as any)._connectTcp = connectSpy;
    expect(await node.probeConnectivity({
      timeoutMs: 40,
      publicOnly: true,
      fallbackTcpEndpoints: [cgnatNode],
    })).toBe('indeterminate');
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('AntseedNode.getPeerRemoteAddress isolates default vs named/removed identities and probeConnectivity isolates throwing onOnline observers', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    const peerId = toPeerId('a'.repeat(40));
    expect(node.getPeerRemoteAddress(peerId)).toBeNull();
    (node as any)._connectionManager = {
      getConnection: (id: string) => (id === peerId ? { remoteAddress: '192.168.1.25' } : undefined),
    };
    (node as any)._buyerIdentities.set('workspace-a', {
      getPeerRemoteAddress: (id: string) => (id === peerId ? '203.0.113.42' : null),
    });
    expect(node.getPeerRemoteAddress(peerId)).toBe('192.168.1.25');
    expect(node.getPeerRemoteAddress(peerId, 'workspace-a')).toBe('203.0.113.42');
    expect(node.getPeerRemoteAddress(peerId, 'removed-workspace')).toBeNull();

    // Throwing onOnline observer on UDP DHT pong must still resolve 'online'.
    const buyer = await startNode('0');
    await new Promise<void>((resolve) => (buyer as any).dht.destroy(() => resolve()));
    (buyer as any).dht = {
      toJSON: () => ({ nodes: [{ host: '198.51.100.10', port: 6881 }] }),
      _sendPing: (target: { host: string; port: number }, cb: (err: Error | null, pong?: { id: Buffer; host: string; port: number }) => void) => {
        queueMicrotask(() => cb(null, { id: Buffer.alloc(20), host: target.host, port: target.port }));
      },
      destroy: (cb?: () => void) => cb?.(),
      nodes: { toArray: () => [{ host: '198.51.100.10', port: 6881 }] },
    };
    expect(await buyer.probeReachability({
      timeoutMs: 100,
      publicOnly: true,
      onOnline: () => { throw new Error('observer failed'); },
    })).toBe('online');

    // TCP fallback reports responding host and isolates throwing onOnline observer.
    (node as any)._dht = { probeReachability: vi.fn(async () => 'offline' as const) };
    (node as any)._connectTcp = () => {
      const sock = Object.assign(new EventEmitter(), {
        unref: () => sock,
        destroy: () => sock,
      });
      queueMicrotask(() => sock.emit('connect'));
      return sock;
    };
    const responders: string[] = [];
    expect(await node.probeConnectivity({
      timeoutMs: 100,
      publicOnly: true,
      fallbackTcpEndpoints: [{ host: '198.51.100.20', port: 7001 }],
      onOnline: (host) => responders.push(host),
    })).toBe('online');
    expect(responders).toEqual(['198.51.100.20']);

    expect(await node.probeConnectivity({
      timeoutMs: 100,
      publicOnly: true,
      fallbackTcpEndpoints: [{ host: '198.51.100.20', port: 7001 }],
      onOnline: () => { throw new Error('tcp observer failed'); },
    })).toBe('online');
  });
});
