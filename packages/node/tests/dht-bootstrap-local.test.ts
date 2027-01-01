import { describe, expect, it, vi } from 'vitest';
import { DHTNode, DEFAULT_DHT_CONFIG, topicToInfoHash } from '../src/discovery/dht-node.js';
import { toPeerId } from '../src/types/peer.js';

describe('localhost DHT bootstrap', () => {
  it('joins another local DHTNode with the default IPv4 resolver', async () => {
    const config = {
      ...DEFAULT_DHT_CONFIG, peerId: toPeerId('a'.repeat(40)), port: 0,
      operationTimeoutMs: 1000, allowPrivateIPs: true,
    };
    const seed = new DHTNode({ ...config, bootstrapNodes: [] });
    let buyer: DHTNode | undefined;
    try {
      await seed.start();
      buyer = new DHTNode({ ...config, bootstrapNodes: [{ host: 'localhost', port: seed.getPort() }] });
      await buyer.start();
      const connectedBuyer = buyer;
      await vi.waitFor(() => expect(connectedBuyer.getNodeCount()).toBeGreaterThan(0), { timeout: 3000 });
    } finally {
      await buyer?.stop();
      await seed.stop();
    }
  }, 10_000);

  it('looks up several topics at once and keeps their peers apart', async () => {
    const config = {
      ...DEFAULT_DHT_CONFIG, peerId: toPeerId('a'.repeat(40)), port: 0, bindHost: '127.0.0.1',
      operationTimeoutMs: 1000, allowPrivateIPs: true,
    };
    const seed = new DHTNode({ ...config, bootstrapNodes: [] });
    let node: DHTNode | undefined;
    try {
      await seed.start();
      node = new DHTNode({ ...config, bootstrapNodes: [{ host: '127.0.0.1', port: seed.getPort() }] });
      await node.start();
      const [first, second, unknown] = ['first', 'second', 'unknown'].map(topicToInfoHash) as [Buffer, Buffer, Buffer];
      await node.announce(first, 7001);
      await node.announce(second, 7002);
      const ports = (await node.lookupEach([second, unknown, first])).map((peers) => [...new Set(peers.map(({ port }) => port))]);
      expect(ports).toEqual([[7002], [], [7001]]);
    } finally {
      await node?.stop();
      await seed.stop();
    }
  }, 10_000);
});
