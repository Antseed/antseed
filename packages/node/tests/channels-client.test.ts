import { Wallet } from 'ethers';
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
});

describe('ChannelsClient behind a seller facade', () => {
  const facade = '0x' + 'f1'.repeat(20);
  const underlying = '0x' + 'c2'.repeat(20);
  const channelId = '0x' + 'e7'.repeat(32);

  /** The contract each write goes to; `probe` answers the facade's channelsAddress(). */
  async function targets(probe: () => Promise<string>): Promise<Record<string, string | undefined>> {
    const client = new ChannelsClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: facade, evmChainId: 31337 });
    client.withProvider({ call: probe } as never);
    const sent: string[] = [];
    vi.spyOn(client as never, '_sendAndWait').mockImplementation((async (_signer: unknown, _address: string, tx: { to: string }) => {
      sent.push(tx.to.toLowerCase());
      return { hash: '0x' };
    }) as never);
    const signer = Wallet.createRandom();
    await client.requestClose(signer, channelId);
    await client.withdraw(signer, channelId);
    await client.settle(signer, channelId, 1n, '0x', '0x');
    await client.close(signer, channelId, 1n, '0x', '0x');
    return { requestClose: sent[0], withdraw: sent[1], settle: sent[2], close: sent[3] };
  }

  it('sends the buyer\'s exits to the contract it names, and the seller\'s writes to the facade', async () => {
    expect(await targets(async () => '0x' + underlying.slice(2).padStart(64, '0')))
      .toEqual({ requestClose: underlying, withdraw: underlying, settle: facade, close: facade });
  });

  it('sends everything to the configured contract when the lookup fails', async () => {
    expect(await targets(async () => { throw new Error('timeout'); }))
      .toEqual({ requestClose: facade, withdraw: facade, settle: facade, close: facade });
  });
});
