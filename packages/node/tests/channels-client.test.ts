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

  it('marks the configured contract as unresolved after an RPC failure, and probes again', async () => {
    const client = makeClient();
    const call = vi.spyOn(client.provider, 'call')
      .mockRejectedValueOnce(Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }))
      .mockResolvedValue(FACADE_ANSWER);

    await expect(client.resolveReadAddress()).resolves.toEqual({ address: CONFIGURED_ADDRESS, resolved: false });
    const second = await client.resolveReadAddress();
    expect({ address: second.address.toLowerCase(), resolved: second.resolved })
      .toEqual({ address: UNDERLYING_ADDRESS, resolved: true });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('keeps a rate-limit error envelope unresolved rather than take it for a revert, and probes again', async () => {
    const client = makeClient();
    const rateLimited = ethCallRpcError({ code: -32005, message: 'rate limit exceeded' });
    // ethers reports it as a call exception, like a revert.
    expect((rateLimited as { code?: string }).code).toBe('CALL_EXCEPTION');
    const call = vi.spyOn(client.provider, 'call')
      .mockRejectedValueOnce(rateLimited)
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
