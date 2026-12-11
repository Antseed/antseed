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

describe('colony pool held funds after a restart', () => {
  it('settles an ended channel in the pool it was reserved for, not the seller contract configured now', async () => {
    const wallet = Wallet.createRandom();
    // Restarted with a replacement pool while a notice for the original one's channel is pending.
    const node = new AntseedNode({
      role: 'seller',
      sellerContract: { sellerContract: REPLACEMENT },
      payments: { enabled: true, rpcUrl: 'http://127.0.0.1:1', chainId: 31337 },
    } as ConstructorParameters<typeof AntseedNode>[0]);
    const channels: Record<string, { sellerEvmAddr?: string }> = {
      ['0x' + 'aa'.repeat(32)]: { sellerEvmAddr: ORIGINAL.slice(2) },
      ['0x' + 'bb'.repeat(32)]: {},
      ['0x' + 'cc'.repeat(32)]: { sellerEvmAddr: wallet.address },
    };
    Object.assign(node as unknown as Record<string, unknown>, {
      _identity: { wallet },
      _providers: [{ name: 'colony-pool', peerCapabilities: [WORKER_E2E_CAPABILITY] }],
      _channelStore: { getChannel: (id: string) => channels[id] ?? null },
    });
    const release = (channelId: string) => (node as unknown as { _releaseColonyPoolHeld(id: string, channels: string, auth: null): Promise<unknown> })._releaseColonyPoolHeld(channelId, CHANNELS, null);
    for (const channelId of Object.keys(channels)) await release(channelId);
    expect(settled).toEqual([
      { pool: ORIGINAL, channelsAddress: CHANNELS, channelId: '0x' + 'aa'.repeat(32) },
      // Stored without its seller: the configured pool.
      { pool: REPLACEMENT, channelsAddress: CHANNELS, channelId: '0x' + 'bb'.repeat(32) },
      // The node's own channel: no pool holds anything for it.
    ]);
  });
});
