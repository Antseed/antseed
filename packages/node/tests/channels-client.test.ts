import { describe, expect, it, vi } from 'vitest';
import { ChannelsClient } from '../src/payments/evm/channels-client.js';

describe('ChannelsClient readAddress probe', () => {
  it('falls back to the configured contract when channelsAddress() returns extra words', async () => {
    const configuredAddress = '0x' + 'cc'.repeat(20);
    const client = new ChannelsClient({
      rpcUrl: 'http://127.0.0.1:8545',
      contractAddress: configuredAddress,
      evmChainId: 31337,
    });

    const provider = (client as unknown as { _provider: { call: ReturnType<typeof vi.fn> } })._provider;
    provider.call = vi.fn().mockResolvedValue(
      '0x' +
      '00000000000000000000000000000000000000000000000000000002540be400' +
      '0000000000000000000000000000000000000000000000000000000000000000' +
      '00000000000000000000000000000000000000000000000000000000680f66a6',
    );

    await expect(client.readAddress).resolves.toBe(configuredAddress);
  });

  it('marks the configured contract as unresolved after an RPC failure, and probes again', async () => {
    const configuredAddress = '0x' + 'cc'.repeat(20);
    const client = new ChannelsClient({
      rpcUrl: 'http://127.0.0.1:8545',
      contractAddress: configuredAddress,
      evmChainId: 31337,
    });

    const provider = (client as unknown as { _provider: { call: ReturnType<typeof vi.fn> } })._provider;
    provider.call = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }))
      .mockResolvedValue('0x' + '00'.repeat(12) + 'ee'.repeat(20));

    await expect(client.resolveReadAddress()).resolves.toEqual({ address: configuredAddress, resolved: false });
    const second = await client.resolveReadAddress();
    expect({ address: second.address.toLowerCase(), resolved: second.resolved })
      .toEqual({ address: '0x' + 'ee'.repeat(20), resolved: true });
    expect(provider.call).toHaveBeenCalledTimes(2);
  });
});
