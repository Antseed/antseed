import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CHAIN_CONFIGS, COLONY_POOL_FACTORIES, type ChannelsClient } from '@antseed/node';
import { ethers, FallbackProvider, type JsonRpcProvider } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerChannelsClient, workerChannelVerifier, workerPayoutAuthorization, workerPoolCodeReader, workerPoolCreditReader, type WorkerChain } from './worker-chain.js';

const BUYER = '0x1000000000000000000000000000000000000001';
const SELLER = '0x2000000000000000000000000000000000000002';
const CHANNEL = `0x${'ab'.repeat(32)}`;
const CHANNELS = new ethers.Interface([
  'function channels(bytes32 channelId) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)',
]);

/** A JSON-RPC endpoint that answers every eth_call with an active channel of BUYER with SELLER. */
async function healthyRpc(evmChainId: number): Promise<{ url: string; calls: () => number; server: Server }> {
  let calls = 0;
  const answer = CHANNELS.encodeFunctionResult('channels', [BUYER, SELLER, 1_000_000n, 0n, ethers.ZeroHash, 0n, 0n, 0n, 1]);
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const requests = [JSON.parse(body)].flat() as Array<{ id: number; method: string }>;
      const replies = requests.map(({ id, method }) => {
        if (method === 'eth_call') calls++;
        const result = method === 'eth_chainId' ? `0x${evmChainId.toString(16)}`
          : method === 'eth_blockNumber' ? '0x10'
          : method === 'eth_call' ? answer
          : null;
        return { jsonrpc: '2.0', id, result };
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(Array.isArray(JSON.parse(body)) ? replies : replies[0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls: () => calls, server };
}

describe('worker channel verification RPCs', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.close(); });

  it('keeps the chain\'s fallback RPCs by default, and drops them for an operator\'s --rpc-url', () => {
    // Every RPC the client may use: the FallbackProvider's, or the one JSON-RPC provider's.
    const urls = (client: ChannelsClient): string[] => {
      const provider = client.provider;
      const providers = provider instanceof FallbackProvider ? provider.providerConfigs.map((config) => config.provider) : [provider];
      return providers.map((p) => (p as JsonRpcProvider)._getConnection().url);
    };
    const base = CHAIN_CONFIGS['base-mainnet'] as unknown as WorkerChain;
    expect(base.fallbackRpcUrls?.length).toBeGreaterThan(0);
    expect(urls(workerChannelsClient('base-mainnet'))).toEqual([base.rpcUrl, ...base.fallbackRpcUrls!]);
    expect(urls(workerChannelsClient('base-mainnet', 'https://rpc.example.org'))).toEqual(['https://rpc.example.org']);
  });

  it('verifies a channel through a healthy fallback when the primary RPC is down', async () => {
    const fallback = await healthyRpc(8453);
    servers.push(fallback.server);
    // A port nothing listens on: every request to the primary fails.
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
    const deadUrl = `http://127.0.0.1:${(dead.address() as AddressInfo).port}`;
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    const chains: Record<string, WorkerChain> = {
      test: { channelsContractAddress: '0x3000000000000000000000000000000000000003', evmChainId: 8453, rpcUrl: deadUrl, fallbackRpcUrls: [fallback.url] },
    };
    const client = workerChannelsClient('test', undefined, undefined, chains);
    const session = await client.getSession(CHANNEL);
    expect(session.buyer.toLowerCase()).toBe(BUYER);
    expect(session.status).toBe(1);
    expect(fallback.calls()).toBeGreaterThan(0);
    // The verifier the CLI uses reads through the same client.
    expect(await workerChannelVerifier('test', undefined, undefined, chains)(CHANNEL, BUYER, SELLER)).toEqual({ deposit: 1_000_000n });
  });
});

describe('worker pool check', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.close(); });
  const POOL = '0x4000000000000000000000000000000000000004';
  const FACTORY = '0x6000000000000000000000000000000000000006';
  const RUNTIME = '0x6080604052';
  const factories = { test: FACTORY };

  /** A JSON-RPC endpoint where the pool holds `code` and the factory answers `isPool` with `created`. */
  async function poolRpc(code: string, created: boolean, signed: string[] = []): Promise<Record<string, WorkerChain>> {
    const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        type Call = { id: number; method: string; params: Array<{ to?: string }> };
        const parsed = JSON.parse(body) as Call | Call[];
        const replies = [parsed].flat().map(({ id, method, params }) => {
          let result: string | null = null;
          if (method === 'eth_chainId') result = '0x2105';
          else if (method === 'eth_getCode') result = code;
          else if (method === 'eth_call' && params[0]?.to?.toLowerCase() === FACTORY) result = word(created ? 1n : 0n);
          // Anything else the pool itself is asked: a nonce, or a digest of its own choosing.
          else if (method === 'eth_call') result = word(0n);
          if (method === 'eth_call') signed.push(params[0]!.to!.toLowerCase());
          return { jsonrpc: '2.0', id, result };
        });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { test: { channelsContractAddress: '0x3000000000000000000000000000000000000003', evmChainId: 8453, rpcUrl: url } };
  }

  it('recognizes only a pool the published factory created', async () => {
    expect(await workerPoolCodeReader('test', undefined, await poolRpc(RUNTIME, true), factories)(POOL)).toEqual({ kind: 'verified' });
    expect(await workerPoolCodeReader('test', undefined, await poolRpc(RUNTIME, false), factories)(POOL)).toEqual({ kind: 'unverified' });
    expect(await workerPoolCodeReader('test', undefined, await poolRpc('0x', false), factories)(POOL)).toEqual({ kind: 'no-contract' });
    // A network with no published factory recognizes no pool contract.
    expect((await workerPoolCodeReader('test', undefined, await poolRpc(RUNTIME, true), {})(POOL)).kind).toBe('unverified');
  });

  it('signs a payout link over a digest it builds itself, for a pool the factory created only', async () => {
    const signer = ethers.Wallet.createRandom();
    const payout = '0x7000000000000000000000000000000000000007';
    const deadline = 2_000_000_000;
    const link = await workerPayoutAuthorization('test', POOL, signer, payout, deadline, undefined, await poolRpc(RUNTIME, true), factories);
    // AntseedColonyPool.payoutDigest for the same arguments, at the pool's nonce 0.
    const digest = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'uint256', 'address', 'address', 'address', 'uint256', 'uint256'],
      [ethers.id('antseed-worker-payout/v1'), 8453, POOL, signer.address, payout, 0, deadline],
    ));
    expect(ethers.verifyMessage(ethers.getBytes(digest), link.signature)).toBe(signer.address);
    expect(link).toMatchObject({ chainId: 8453, pool: POOL, worker: signer.address, payout, deadline });

    const sign = vi.spyOn(signer, 'signMessage');
    await expect(workerPayoutAuthorization('test', POOL, signer, payout, deadline, undefined, await poolRpc(RUNTIME, false), factories))
      .rejects.toThrow(/nothing was signed/);
    await expect(workerPayoutAuthorization('test', POOL, signer, payout, deadline, undefined, await poolRpc(RUNTIME, true), {}))
      .rejects.toThrow(/nothing was signed/);
    expect(sign).not.toHaveBeenCalled();
  });

  it('has a factory published for each network by default', () => {
    for (const network of ['base-mainnet', 'base-sepolia', 'base-local']) {
      expect(COLONY_POOL_FACTORIES[network as keyof typeof COLONY_POOL_FACTORIES]).toMatch(/^0x[0-9a-fA-F]{40}$/);
    }
  });
});

describe('worker pool credit reads', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.close(); });
  const POOL = '0x4000000000000000000000000000000000000004';
  const REGISTRY = '0x5000000000000000000000000000000000000005';
  const TRUSTED = '0x3000000000000000000000000000000000000003';
  const WORKER = '0x7000000000000000000000000000000000000007';
  const POOL_ABI = new ethers.Interface([
    'function workerCredit(bytes32 channelId, address worker) view returns (uint128 settled, uint128 credited)',
    'function heldUnattributedFrom(address channelsContract, bytes32 channelId) view returns (uint256 gross, uint256 net)',
    'function heldReleaseAt(bytes32 channelId) view returns (uint256)',
    'function registry() view returns (address)',
    'function channels() view returns (address)',
  ]);

  /** A pool whose registry names `current` as its Channels contract; records the Channels address held funds are read for. */
  async function poolRpc(current: string): Promise<{ chains: Record<string, WorkerChain>; heldFor: string[] }> {
    const heldFor: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { id: number; method: string; params?: Array<{ to?: string; data?: string }> } | Array<{ id: number; method: string; params?: Array<{ to?: string; data?: string }> }>;
        const replies = [parsed].flat().map(({ id, method, params }) => {
          if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: '0x2105' };
          if (method === 'eth_blockNumber') return { jsonrpc: '2.0', id, result: '0x10' };
          if (method !== 'eth_call') return { jsonrpc: '2.0', id, result: null };
          const call = POOL_ABI.parseTransaction({ data: params![0]!.data! })!;
          const result = call.name === 'workerCredit' ? POOL_ABI.encodeFunctionResult('workerCredit', [500n, 400n])
            : call.name === 'heldUnattributedFrom' ? (heldFor.push((call.args[0] as string).toLowerCase()), POOL_ABI.encodeFunctionResult('heldUnattributedFrom', [100n, 90n]))
            : call.name === 'heldReleaseAt' ? POOL_ABI.encodeFunctionResult('heldReleaseAt', [0n])
            : call.name === 'registry' ? POOL_ABI.encodeFunctionResult('registry', [REGISTRY])
            : POOL_ABI.encodeFunctionResult('channels', [current]);
          return { jsonrpc: '2.0', id, result };
        });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { chains: { test: { channelsContractAddress: TRUSTED, evmChainId: 8453, rpcUrl: url } }, heldFor };
  }

  it('reads credit for the Channels contract payments are signed for, and none once the registry names another', async () => {
    const current = await poolRpc(TRUSTED);
    expect(await workerPoolCreditReader('test', undefined, undefined, current.chains)(POOL, CHANNEL, WORKER))
      .toEqual({ settled: 500n, credited: 400n, held: 100n, heldReleaseAt: 0n });
    expect(current.heldFor).toEqual([TRUSTED]);
    // The registry moved to a new Channels contract: the pool's unscoped figures are no longer this channel's.
    const rotated = await poolRpc('0x9000000000000000000000000000000000000009');
    expect(await workerPoolCreditReader('test', undefined, undefined, rotated.chains)(POOL, CHANNEL, WORKER)).toBe('other-channels');
    // An operator's --channels-address is the deployment checked against.
    const overridden = await poolRpc('0x9000000000000000000000000000000000000009');
    expect(await workerPoolCreditReader('test', undefined, '0x9000000000000000000000000000000000000009', overridden.chains)(POOL, CHANNEL, WORKER))
      .toMatchObject({ settled: 500n, credited: 400n });
    expect(overridden.heldFor).toEqual(['0x9000000000000000000000000000000000000009']);
  });
});
