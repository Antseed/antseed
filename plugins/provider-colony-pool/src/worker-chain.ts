import { CHAIN_CONFIGS, COLONY_POOL_FACTORIES, ChannelsClient } from '@antseed/node';
import { ColonyPoolClient, isColonyPool, type WorkerPayoutAuthorization } from '@antseed/node/payments';
import type { AbstractSigner } from 'ethers';
import type { ChannelsDomain } from '@antseed/node/worker-e2e';
import { trustedChannelVerifier, type ChannelVerifier, type PoolCodeReader, type PoolCreditReader } from './worker.js';

export interface WorkerChain {
  channelsContractAddress: string;
  evmChainId: number;
  rpcUrl: string;
  fallbackRpcUrls?: string[];
}

/**
 * The chain's RPC endpoints a worker reads with: the chain's own RPC and its
 * fallbacks, so one endpoint failing does not refuse every paid request. An
 * operator's `--rpc-url` replaces both, as elsewhere in Antseed: its fallbacks
 * would be the chain default's, not the operator's.
 */
function resolveWorkerChain(chainId: string, rpcUrl: string | undefined, chains: Record<string, WorkerChain | undefined>) {
  const chain = chains[chainId];
  if (!chain) throw new Error(`Unknown --chain-id ${chainId}`);
  const fallbacks = rpcUrl ? [] : chain.fallbackRpcUrls ?? [];
  return {
    channelsAddress: chain.channelsContractAddress,
    evmChainId: chain.evmChainId,
    rpc: {
      rpcUrl: rpcUrl ?? chain.rpcUrl,
      evmChainId: chain.evmChainId,
      ...(fallbacks.length > 0 ? { fallbackRpcUrls: fallbacks } : {}),
    },
  };
}

/** The Channels client a worker verifies requests with. */
export function workerChannelsClient(
  chainId: string,
  rpcUrl?: string,
  channelsAddress?: string,
  chains: Record<string, WorkerChain | undefined> = CHAIN_CONFIGS as Record<string, WorkerChain | undefined>,
): ChannelsClient {
  const resolved = resolveWorkerChain(chainId, rpcUrl, chains);
  return new ChannelsClient({ ...resolved.rpc, contractAddress: channelsAddress ?? resolved.channelsAddress });
}

/** The Channels deployment buyers sign SpendingAuths for: the one this worker reads channels on. */
export function workerChannelsDomain(
  chainId: string,
  channelsAddress?: string,
  chains: Record<string, WorkerChain | undefined> = CHAIN_CONFIGS as Record<string, WorkerChain | undefined>,
): ChannelsDomain {
  const resolved = resolveWorkerChain(chainId, undefined, chains);
  return { chainId: resolved.evmChainId, channelsAddress: channelsAddress ?? resolved.channelsAddress };
}

/**
 * Reads channels from the chain's Channels contract, as this worker's own
 * config names it: never through a contract the pool points at.
 */
export function workerChannelVerifier(
  chainId: string,
  rpcUrl?: string,
  channelsAddress?: string,
  chains?: Record<string, WorkerChain | undefined>,
): ChannelVerifier {
  const client = workerChannelsClient(chainId, rpcUrl, channelsAddress, chains);
  return trustedChannelVerifier((channel) => client.getSession(channel));
}

function resolveWorkerPool(chainId: string, pool: string, rpcUrl: string | undefined, chains: Record<string, WorkerChain | undefined>) {
  const { evmChainId, rpc } = resolveWorkerChain(chainId, rpcUrl, chains);
  return { evmChainId, client: new ColonyPoolClient({ ...rpc, contractAddress: pool }) };
}

/** The pool contract `pool` on the worker's chain, read through its RPC endpoints. */
export function workerPoolClient(
  chainId: string,
  pool: string,
  rpcUrl?: string,
  chains: Record<string, WorkerChain | undefined> = CHAIN_CONFIGS as Record<string, WorkerChain | undefined>,
): ColonyPoolClient {
  return resolveWorkerPool(chainId, pool, rpcUrl, chains).client;
}

/**
 * Reads a pool contract's settlement of a channel and its credit to a worker
 * there, in one call (`workerCredit`), on the same RPC endpoints the worker
 * reads channels with. Only for channels of the Channels deployment the
 * worker verifies payments for (`channelsAddress`, its signing domain):
 * 'other-channels' when the pool's registry names another at that block.
 */
export function workerPoolCreditReader(
  chainId: string,
  rpcUrl?: string,
  channelsAddress?: string,
  chains: Record<string, WorkerChain | undefined> = CHAIN_CONFIGS as Record<string, WorkerChain | undefined>,
): PoolCreditReader {
  const channels = workerChannelsDomain(chainId, channelsAddress, chains).channelsAddress;
  const clients = new Map<string, ColonyPoolClient>();
  return (pool, channel, worker) => {
    let client = clients.get(pool.toLowerCase());
    if (!client) {
      client = workerPoolClient(chainId, pool, rpcUrl, chains);
      clients.set(pool.toLowerCase(), client);
    }
    return client.workerCredit(channel, worker, channels);
  };
}

/**
 * What a pool address holds on the worker's chain: a genuine AntseedColonyPool
 * (created by the chain's published factory), no contract (a seller paying
 * workers from its own address), or another contract.
 */
export function workerPoolCodeReader(
  chainId: string,
  rpcUrl?: string,
  chains: Record<string, WorkerChain | undefined> = CHAIN_CONFIGS as Record<string, WorkerChain | undefined>,
  factories: Record<string, string | undefined> = COLONY_POOL_FACTORIES,
): PoolCodeReader {
  const factory = factories[chainId];
  return async (pool) => {
    const provider = workerPoolClient(chainId, pool, rpcUrl, chains).provider;
    if (await provider.getCode(pool) === '0x') return { kind: 'no-contract' };
    return factory && await isColonyPool(provider, factory, pool) ? { kind: 'verified' } : { kind: 'unverified' };
  };
}

/** Sign a payout link for a pool the chain's published factory created; throws for any other. */
export async function workerPayoutAuthorization(
  chainId: string,
  pool: string,
  signer: AbstractSigner,
  payout: string,
  deadline: number,
  rpcUrl?: string,
  chains: Record<string, WorkerChain | undefined> = CHAIN_CONFIGS as Record<string, WorkerChain | undefined>,
  factories: Record<string, string | undefined> = COLONY_POOL_FACTORIES,
): Promise<WorkerPayoutAuthorization> {
  const { evmChainId, client } = resolveWorkerPool(chainId, pool, rpcUrl, chains);
  const factory = factories[chainId];
  if (!factory) throw new Error(`No Antseed colony pool factory is published for ${chainId}; nothing was signed`);
  return client.signPayoutAuthorization(signer, payout, deadline, { evmChainId, factory });
}
