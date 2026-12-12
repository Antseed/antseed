import { Wallet } from 'ethers';
import { describe, expect, it, vi } from 'vitest';

const settled = vi.hoisted(() => [] as Array<{ pool: string; channelsAddress: string; channelId: string }>);
vi.mock('../src/colony-pool/held-release.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/colony-pool/held-release.js')>()),
  settleEndedChannelHeld: vi.fn(async (client: { contractAddress: string }, _signer: unknown, channelsAddress: string, channelId: string) => {
    settled.push({ pool: client.contractAddress.toLowerCase(), channelsAddress, channelId });
    return null;
  }),
}));

const { AntseedNode } = await import('../src/node.js');
const { WORKER_E2E_CAPABILITY } = await import('../src/colony-pool/e2e.js');

const ORIGINAL = '0x' + '33'.repeat(20);
const REPLACEMENT = '0x' + '44'.repeat(20);
const CHANNELS = '0x' + '11'.repeat(20);

type HeldInternals = {
  _endedColonyPool(channel: { sessionId: string; sellerEvmAddr?: string }): string | null;
  _releaseColonyPoolHeld(id: string, channels: string, auth: null, pool: string | null): Promise<unknown>;
};

function seller(config: Record<string, unknown>, internals: Record<string, unknown>): HeldInternals {
  const node = new AntseedNode({ role: 'seller', ...config } as ConstructorParameters<typeof AntseedNode>[0]);
  Object.assign(node as unknown as Record<string, unknown>, internals);
  return node as unknown as HeldInternals;
}

describe('colony pool held funds after a restart', () => {
  it('names, as a channel ends, the pool it was reserved for, not the seller contract configured now', () => {
    const wallet = Wallet.createRandom();
    // Running a replacement pool when a channel of the original one ends.
    const node = seller({ sellerContract: { sellerContract: REPLACEMENT } }, {
      _identity: { wallet },
      _providers: [{ name: 'colony-pool', peerCapabilities: [WORKER_E2E_CAPABILITY] }],
      _channelStore: { getChannelWorkers: () => [] },
    });
    expect(node._endedColonyPool({ sessionId: '0x' + 'aa'.repeat(32), sellerEvmAddr: ORIGINAL.slice(2) })).toBe(ORIGINAL);
    // Stored without its seller: the configured pool.
    expect(node._endedColonyPool({ sessionId: '0x' + 'bb'.repeat(32) })).toBe(REPLACEMENT);
    // The node's own channel: no pool holds anything for it.
    expect(node._endedColonyPool({ sessionId: '0x' + 'cc'.repeat(32), sellerEvmAddr: wallet.address })).toBeNull();
  });

  it('names no pool for a seller contract no colony pool served', () => {
    const node = seller({ sellerContract: { sellerContract: REPLACEMENT } }, {
      _identity: { wallet: Wallet.createRandom() },
      _providers: [{ name: 'openai' }],
      _channelStore: { getChannelWorkers: () => [] },
    });
    expect(node._endedColonyPool({ sessionId: '0x' + 'aa'.repeat(32), sellerEvmAddr: ORIGINAL.slice(2) })).toBeNull();
  });

  it('settles a pending notice in the pool it names, after a restart without the colony provider or its pool configured', async () => {
    settled.length = 0;
    const node = seller({ payments: { enabled: true, rpcUrl: 'http://127.0.0.1:1', chainId: 31337 } }, {
      _identity: { wallet: Wallet.createRandom() },
      _providers: [{ name: 'openai' }],
    });
    await node._releaseColonyPoolHeld('0x' + 'aa'.repeat(32), CHANNELS, null, ORIGINAL);
    await node._releaseColonyPoolHeld('0x' + 'bb'.repeat(32), CHANNELS, null, null);
    expect(settled).toEqual([{ pool: ORIGINAL, channelsAddress: CHANNELS, channelId: '0x' + 'aa'.repeat(32) }]);
  });

  it('keeps the notice, by rejecting, when it cannot reach the chain to settle the pool', async () => {
    const node = seller({}, { _identity: { wallet: Wallet.createRandom() } });
    await expect(node._releaseColonyPoolHeld('0x' + 'aa'.repeat(32), CHANNELS, null, ORIGINAL)).rejects.toThrow(/No chain access/);
  });
});
