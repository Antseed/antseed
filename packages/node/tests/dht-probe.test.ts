import { createServer, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DHT_CONFIG,
  DHTNode,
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

  it('AntseedNode.probeConnectivity returns indeterminate when DHT is absent and delegates when present', async () => {
    const node = new AntseedNode({ role: 'buyer' });
    expect(await node.probeConnectivity()).toBe('indeterminate');

    const probeReachability = vi.fn(async () => 'online' as const);
    (node as any)._dht = { probeReachability };
    expect(await node.probeConnectivity({ timeoutMs: 500, excludeHost: '203.0.113.5' })).toBe('online');
    expect(probeReachability).toHaveBeenCalledWith({ timeoutMs: 500, excludeHost: '203.0.113.5' });
  });

  it('AntseedNode.probeConnectivity falls back to TCP peers when UDP DHT is offline', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;

    try {
      const node = new AntseedNode({ role: 'buyer' });
      const probeReachability = vi.fn(async () => 'offline' as const);
      (node as any)._dht = { probeReachability };

      // Reachable TCP fallback peer proves buyer TCP connectivity is up even when UDP DHT timed out.
      const online = await node.probeConnectivity({
        timeoutMs: 500,
        excludeHost: '203.0.113.10',
        fallbackTcpEndpoints: [{ host: '127.0.0.1', port }],
      });
      expect(online).toBe('online');
      expect(probeReachability).toHaveBeenCalledWith({ timeoutMs: 500, excludeHost: '203.0.113.10' });

      // Once all TCP fallback peers are closed/unreachable, returns offline.
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const offline = await node.probeConnectivity({
        timeoutMs: 500,
        fallbackTcpEndpoints: [{ host: '127.0.0.1', port }],
      });
      expect(offline).toBe('offline');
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
});
