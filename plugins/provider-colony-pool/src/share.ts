import { Contract, JsonRpcProvider } from 'ethers';

const OPERATOR_FEE_ABI = ['function operatorFeeBps() view returns (uint256)'];
const POOL_REGISTRY_ABI = ['function registry() view returns (address)'];
const REGISTRY_CHANNELS_ABI = ['function channels() view returns (address)'];
const PROTOCOL_FEE_ABI = ['function PLATFORM_FEE_BPS() view returns (uint256)'];
/** How often the share and the protocol fee are read again, so a changed fee reaches estimates and new workers. */
export const WORKER_SHARE_REFRESH_MS = 10 * 60_000;
/**
 * The protocol fee assumed when it isn't read from the chain: AntseedChannels' `PLATFORM_FEE_BPS`
 * on Base mainnet (400, 4%; the contract's owner can change it, up to 10%).
 */
export const DEFAULT_PROTOCOL_FEE_BPS = 400;

function rpcProvider(rpcUrl: string): JsonRpcProvider {
  return new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
}

/**
 * What an AntseedColonyPool contract pays its workers, in basis points of the net payout:
 * everything its operator fee leaves.
 */
export async function readWorkerShareBps(rpcUrl: string, pool: string): Promise<number> {
  const contract = new Contract(pool, OPERATOR_FEE_ABI, rpcProvider(rpcUrl));
  const fee = Number(await contract.getFunction('operatorFeeBps')());
  if (!Number.isInteger(fee) || fee < 0 || fee > 10_000) throw new Error(`Pool ${pool} reports an operator fee of ${fee} bps`);
  return 10_000 - fee;
}

/**
 * The protocol fee AntseedChannels takes from each settlement, in basis points: `PLATFORM_FEE_BPS`
 * on the Channels contract the pool contract's registry names now.
 */
export async function readProtocolFeeBps(rpcUrl: string, pool: string): Promise<number> {
  const provider = rpcProvider(rpcUrl);
  const registry = String(await new Contract(pool, POOL_REGISTRY_ABI, provider).getFunction('registry')());
  const channels = String(await new Contract(registry, REGISTRY_CHANNELS_ABI, provider).getFunction('channels')());
  const fee = Number(await new Contract(channels, PROTOCOL_FEE_ABI, provider).getFunction('PLATFORM_FEE_BPS')());
  if (!Number.isInteger(fee) || fee < 0 || fee > 10_000) throw new Error(`Channels contract ${channels} reports a protocol fee of ${fee} bps`);
  return fee;
}
