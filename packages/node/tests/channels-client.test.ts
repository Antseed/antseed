import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonRpcProvider } from 'ethers';
import { ChannelsClient } from '../src/payments/evm/channels-client.js';
import { ChannelRpc } from './helpers/channel-rpc.js';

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
  const rpcs: ChannelRpc[] = [];
  afterEach(async () => { await Promise.all(rpcs.splice(0).map((rpc) => rpc.close())); });

  /** A backend whose block 1234 is its own, with its own deposit. */
  async function backend(byte: string, deposit: bigint): Promise<ChannelRpc> {
    const rpc = await new ChannelRpc({
      number: 1234, hash: `0x${byte.repeat(32)}`, timeSec: 1_700_000_000, channel: { buyer: `0x${'11'.repeat(20)}`, deposit, settled: 0n, status: 1 },
    }).listen();
    rpcs.push(rpc);
    return rpc;
  }
  const clientOf = (first: ChannelRpc, ...fallbacks: ChannelRpc[]): ChannelsClient => new ChannelsClient({
    rpcUrl: first.url, fallbackRpcUrls: fallbacks.map((rpc) => rpc.url), contractAddress: CONFIGURED_ADDRESS, evmChainId: 31337,
  });
  const channelId = '0x' + 'ab'.repeat(32);
  const canonical = (blockHash: string): object => ({ blockHash, requireCanonical: true });

  it('names the finalized block by its hash, and a channel is read as of exactly that block', async () => {
    const rpc = await backend('aa', 300_000n);
    const client = clientOf(rpc);
    const block = await client.getFinalizedBlock();
    expect(block).toEqual({ number: 1234, hash: rpc.block.hash, timeSec: 1_700_000_000 });
    await expect(client.getSession(channelId, block.hash)).resolves.toMatchObject({ deposit: 300_000n, status: 1 });
    expect(rpc.asked).toEqual([['eth_getBlockByNumber', 'finalized'], ['eth_call', canonical(rpc.block.hash)]]);
  });

  it('takes no answer of a fallback that has another block at that height', async () => {
    const [first, second] = [await backend('aa', 300_000n), await backend('bb', 1n)];
    const client = clientOf(first, second);
    const { hash } = await client.getFinalizedBlock();
    expect(hash).toBe(first.block.hash);
    first.callsFail = true;
    await expect(client.getSession(channelId, hash)).rejects.toThrow();
    expect(second.asked).toEqual([['eth_call', canonical(hash)]]);
    first.callsFail = false;
    await expect(client.getSession(channelId, hash)).resolves.toMatchObject({ deposit: 300_000n });
  });

  it('asks the next backend that has the block when the first one fails', async () => {
    const [first, second] = [await backend('aa', 300_000n), await backend('aa', 300_000n)];
    first.callsFail = true;
    await expect(clientOf(first, second).getSession(channelId, first.block.hash)).resolves.toMatchObject({ deposit: 300_000n });
  });

  it.each([null, { number: 1234, hash: null, timestamp: 1_700_000_000 }])('fails when the finalized block cannot be read: %j', async (block) => {
    const client = makeClient();
    vi.spyOn(client.provider, 'getBlock').mockResolvedValue(block as never);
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
