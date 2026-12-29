import { afterEach, describe, expect, it, vi } from 'vitest';
import { NatTraversal } from '../src/p2p/nat-traversal.js';

const { clients, FakeNatAPI } = vi.hoisted(() => {
  const clients: Array<InstanceType<typeof FakeNatAPI>> = [];
  class FakeNatAPI {
    destroy = vi.fn(async () => {});
    unmap = vi.fn(async () => {});
    map = vi.fn(async () => true);
    externalIp = vi.fn(async () => '198.51.100.20');
    constructor(readonly options: { autoUpdate?: boolean }) { clients.push(this); }
  }
  return { clients, FakeNatAPI };
});
vi.mock('@silentbot1/nat-api', () => ({ default: FakeNatAPI }));

const PORTS = [{ port: 4000, protocol: 'TCP' as const }];

describe('NatTraversal', () => {
  afterEach(() => { clients.length = 0; });

  it('leaves the renewal to the library unless told otherwise', async () => {
    await new NatTraversal().mapPorts(PORTS);
    await new NatTraversal({ autoUpdate: false }).mapPorts(PORTS);
    expect(clients.map(({ options }) => options.autoUpdate)).toEqual([true, false]);
  });

  it('asks the router anew on every call and leaves no earlier client open', async () => {
    const nat = new NatTraversal({ autoUpdate: false });
    expect((await nat.mapPorts(PORTS)).success).toBe(true);
    expect((await nat.mapPorts(PORTS)).success).toBe(true);
    expect(clients.map(({ map, destroy }) => [map.mock.calls.length, destroy.mock.calls.length])).toEqual([[1, 1], [1, 0]]);
    // Destroying the first client removed its mapping, so that has to come before the new one.
    expect(clients[0]!.destroy.mock.invocationCallOrder[0]).toBeLessThan(clients[1]!.map.mock.invocationCallOrder[0]!);
  });

  it('opens nothing after a cleanup that came in the middle', async () => {
    const nat = new NatTraversal();
    await nat.mapPorts(PORTS);
    const again = nat.mapPorts(PORTS);
    await nat.cleanup();
    expect((await again).success).toBe(false);
    expect(clients).toHaveLength(1);
  });
});
