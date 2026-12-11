import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CHAIN_CONFIGS, COLONY_POOL_RUNTIME_CODE_HASHES, type ChannelsClient } from '@antseed/node';
import { ethers, FallbackProvider, type JsonRpcProvider } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';
import { workerChannelsClient, workerChannelVerifier, workerPoolCodeReader, workerPoolCreditReader, type WorkerChain } from './worker-chain.js';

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

describe('worker pool code check', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.close(); });
  const POOL = '0x4000000000000000000000000000000000000004';
  const GENUINE = '0x6080604052';

  /** A JSON-RPC endpoint whose eth_getCode answers `code`. */
  async function codeRpc(code: string): Promise<Record<string, WorkerChain>> {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { id: number; method: string } | Array<{ id: number; method: string }>;
        const replies = [parsed].flat().map(({ id, method }) => ({
          jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x2105' : method === 'eth_getCode' ? code : null,
        }));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { test: { channelsContractAddress: '0x3000000000000000000000000000000000000003', evmChainId: 8453, rpcUrl: url } };
  }

  it('tells a genuine pool, another contract and no contract apart by the network\'s published hash', async () => {
    const known = { test: ethers.keccak256(GENUINE).toUpperCase().replace('0X', '0x') };
    expect(await workerPoolCodeReader('test', undefined, await codeRpc(GENUINE), known)(POOL)).toEqual({ kind: 'verified' });
    expect(await workerPoolCodeReader('test', undefined, await codeRpc('0x6080'), known)(POOL))
      .toEqual({ kind: 'unverified', hash: ethers.keccak256('0x6080') });
    expect(await workerPoolCodeReader('test', undefined, await codeRpc('0x'), known)(POOL)).toEqual({ kind: 'no-contract' });
    // A network with no published hash recognizes no pool contract.
    expect((await workerPoolCodeReader('test', undefined, await codeRpc(GENUINE), {})(POOL)).kind).toBe('unverified');
  });

  it('checks against the hashes published for each network by default', () => {
    for (const network of ['base-mainnet', 'base-sepolia', 'base-local']) {
      expect(COLONY_POOL_RUNTIME_CODE_HASHES[network as keyof typeof COLONY_POOL_RUNTIME_CODE_HASHES]).toMatch(/^0x[0-9a-f]{64}$/);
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
