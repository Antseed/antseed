import { describe, expect, it, vi } from 'vitest';
import { JsonRpcProvider } from 'ethers';
import { ChannelsClient } from '../src/payments/evm/channels-client.js';

const CONFIGURED_ADDRESS = '0x' + 'cc'.repeat(20);
const UNDERLYING_ADDRESS = '0x' + 'ee'.repeat(20);
const FACADE_ANSWER = '0x' + '00'.repeat(12) + UNDERLYING_ADDRESS.slice(2);

function makeClient(): ChannelsClient {
  return new ChannelsClient({
    rpcUrl: 'http://127.0.0.1:8545',
    contractAddress: CONFIGURED_ADDRESS,
    evmChainId: 31337,
  });
}

/** The error ethers raises for a JSON-RPC error envelope answering the probe's `eth_call`. */
function ethCallRpcError(error: { code: number; message: string; data?: string }): Error {
  const provider = new JsonRpcProvider('http://127.0.0.1:1', 31337, { staticNetwork: true });
  const err = provider.getRpcError(
    { method: 'eth_call', params: [{ to: CONFIGURED_ADDRESS, data: '0x' }], id: 1, jsonrpc: '2.0' },
    { id: 1, error },
  );
  provider.destroy();
  return err;
}

describe('ChannelsClient getFinalizedBlock', () => {
  it('names the finalized block with its time, and a channel is read as of it', async () => {
    const client = makeClient();
    const getBlock = vi.spyOn(client.provider, 'getBlock').mockResolvedValue({ number: 1234, timestamp: 1_700_000_000 } as never);
    const call = vi.spyOn(client.provider, 'call').mockImplementation(async (tx) => (tx.blockTag === undefined ? '0x' : '0x' + '00'.repeat(32 * 9)));

    const block = await client.getFinalizedBlock();
    expect(getBlock).toHaveBeenCalledWith('finalized');
    expect(block).toEqual({ number: 1234, timeSec: 1_700_000_000 });
    await expect(client.getSession('0x' + 'ab'.repeat(32), block.number)).resolves.toMatchObject({ deposit: 0n, status: 0 });
    expect(call.mock.calls.at(-1)![0].blockTag).toBe(1234);
  });

  it('fails when the finalized block cannot be read', async () => {
    const client = makeClient();
    vi.spyOn(client.provider, 'getBlock').mockResolvedValue(null);
    await expect(client.getFinalizedBlock()).rejects.toThrow(/finalized block/);
  });
});

describe('ChannelsClient readAddress probe', () => {
  it('falls back to the configured contract when channelsAddress() returns extra words', async () => {
    const client = makeClient();
    vi.spyOn(client.provider, 'call').mockResolvedValue(
      '0x' +
      '00000000000000000000000000000000000000000000000000000002540be400' +
      '0000000000000000000000000000000000000000000000000000000000000000' +
      '00000000000000000000000000000000000000000000000000000000680f66a6',
    );

    await expect(client.readAddress).resolves.toBe(CONFIGURED_ADDRESS);
  });

  it.each([
    ['a request timeout', () => Object.assign(new Error('request timeout'), { code: 'TIMEOUT' })],
    ['a rate-limit error envelope', () => {
      const rateLimited = ethCallRpcError({ code: -32005, message: 'rate limit exceeded' });
      // ethers reports it as a call exception, like a revert.
      expect((rateLimited as { code?: string }).code).toBe('CALL_EXCEPTION');
      return rateLimited;
    }],
  ])('marks the configured contract as unresolved after %s, and probes again', async (_label, failure) => {
    const client = makeClient();
    const call = vi.spyOn(client.provider, 'call')
      .mockRejectedValueOnce(failure())
      .mockResolvedValue(FACADE_ANSWER);

    await expect(client.resolveReadAddress()).resolves.toEqual({ address: CONFIGURED_ADDRESS, resolved: false });
    const second = await client.resolveReadAddress();
    expect({ address: second.address.toLowerCase(), resolved: second.resolved })
      .toEqual({ address: UNDERLYING_ADDRESS, resolved: true });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('keeps a "header not found" error envelope unresolved', async () => {
    const client = makeClient();
    vi.spyOn(client.provider, 'call').mockRejectedValue(ethCallRpcError({ code: -32000, message: 'header not found' }));

    await expect(client.resolveReadAddress()).resolves.toEqual({ address: CONFIGURED_ADDRESS, resolved: false });
  });

  it.each([
    ['the revert code', { code: 3, message: 'execution reverted', data: '0x' }],
    ['a revert message', { code: -32000, message: 'execution reverted' }],
  ])('takes a revert reported with %s as a confirmed non-facade, and probes no more', async (_label, error) => {
    const client = makeClient();
    const call = vi.spyOn(client.provider, 'call').mockRejectedValue(ethCallRpcError(error));

    await expect(client.resolveReadAddress()).resolves.toEqual({ address: CONFIGURED_ADDRESS, resolved: true });
    await expect(client.resolveReadAddress()).resolves.toEqual({ address: CONFIGURED_ADDRESS, resolved: true });
    expect(call).toHaveBeenCalledTimes(1);
  });
});
