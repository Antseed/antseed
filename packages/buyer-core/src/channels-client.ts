import { type AbstractProvider, type AbstractSigner, Contract, ethers, isHexString, type JsonRpcProvider } from 'ethers';
import { BaseEvmClient, isContractRevert } from './base-evm-client.js';

export interface ChannelsClientConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  contractAddress: string;
  evmChainId?: number;
}

export interface AgentStats {
  channelCount: number;
  ghostCount: number;
  totalVolumeUsdc: bigint;
  lastSettledAt: number;
}

export interface ChannelInfo {
  buyer: string;
  seller: string;
  deposit: bigint;
  settled: bigint;
  metadataHash: string;
  deadline: bigint;
  settledAt: bigint;
  closeRequestedAt: bigint;
  status: number;
}

const CHANNELS_ABI = [
  'function reserve(address buyer, bytes32 salt, uint128 maxAmount, uint256 deadline, bytes buyerSig) external',
  'function settle(bytes32 channelId, uint128 cumulativeAmount, bytes metadata, bytes buyerSig) external',
  'function close(bytes32 channelId, uint128 finalAmount, bytes metadata, bytes buyerSig) external',
  'function topUp(bytes32 channelId, uint128 cumulativeAmount, bytes metadata, bytes spendingSig, uint128 newMaxAmount, uint256 deadline, bytes reserveSig) external',
  'function requestClose(bytes32 channelId) external',
  'function withdraw(bytes32 channelId) external',
  'function channels(bytes32 channelId) external view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)',
  'function computeChannelId(address buyer, address seller, bytes32 salt) external pure returns (bytes32)',
  'function getAgentStats(uint256 agentId) external view returns (uint64 channelCount, uint64 ghostCount, uint256 totalVolumeUsdc, uint64 lastSettledAt)',
  'function domainSeparator() external view returns (bytes32)',
  'function FIRST_SIGN_CAP() external view returns (uint256)',
  'function TOP_UP_SETTLED_THRESHOLD_BPS() external view returns (uint256)',
  'event CloseRequested(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint256 gracePeriodEnd)',
] as const;

/// @dev Probe ABI for the seller-facade passthrough. Present on
///      AntseedSellerDelegation (and derivatives like DiemStakingProxy); absent
///      on plain AntseedChannels. Used at init to discover the underlying
///      channels contract when the configured address is a seller facade.
const SELLER_FACADE_PROBE_ABI = [
  'function channelsAddress() external view returns (address)',
] as const;

export interface CloseRequestedEvent {
  channelId: string;
  buyer: string;
}

/** A block to read a channel as of (see `ChannelsClient.getSession`). */
export interface BlockRead {
  number: number;
  hash: string;
  timeSec: number;
}

/** The channels contract reads go to, and whether the facade probe answered. */
export interface ReadAddress {
  address: string;
  resolved: boolean;
}

export class ChannelsClient extends BaseEvmClient {
  /**
   * The underlying AntseedChannels address used for reads + event filters.
   * When the configured `contractAddress` is a seller facade (e.g.
   * DiemStakingProxy), this resolves to the real channels contract via the
   * facade's `channelsAddress()` view. Otherwise it equals `_contractAddress`.
   * Probed lazily on first read.
   */
  private _readAddressPromise: Promise<ReadAddress> | null = null;

  constructor(config: ChannelsClientConfig) {
    super(config.rpcUrl, config.contractAddress, config.fallbackRpcUrls, config.evmChainId);
  }

  /**
   * Resolve the read address (underlying AntseedChannels). If the configured
   * contract exposes `channelsAddress()` (i.e. is a seller facade), use that.
   * Otherwise fall back to the configured address.
   *
   * Three outcomes:
   *   1. Probe returns a single ABI-encoded address word → confirmed: the
   *      facade's channels contract if it differs from the configured
   *      address, the configured address otherwise.
   *   2. Probe returns `0x`, the contract reverts, or the payload is no
   *      address word (wrong length, non-string) → confirmed non-facade.
   *      These are all "selector isn't implemented" signals.
   *   3. The request fails on every RPC backend (network timeout, RPC 5xx, a
   *      JSON-RPC error such as a rate limit or "header not found") →
   *      temporary fallback: the configured address with `resolved: false`.
   *
   * One probe runs at a time and callers share it. Only a confirmed result
   * (`resolved: true`) is cached; after a temporary fallback the next call
   * probes again. `readAddress` returns the fallback address as it is. A caller
   * that must know whether the configured contract is a facade (a seller's own
   * on-chain address and EIP-712 domain depend on it) uses this method and
   * checks `resolved` before using the address.
   */
  resolveReadAddress(): Promise<ReadAddress> {
    if (this._readAddressPromise) return this._readAddressPromise;
    const shared = this._probeReadAddress().then((result) => {
      if (!result.resolved) this._forgetProbe(shared);
      return result;
    });
    // `_probeReadAddress` catches what the RPC throws; anything else is not cached either.
    shared.catch(() => this._forgetProbe(shared));
    this._readAddressPromise = shared;
    return shared;
  }

  private _forgetProbe(probe: Promise<ReadAddress>): void {
    if (this._readAddressPromise === probe) this._readAddressPromise = null;
  }

  /** One `channelsAddress()` call to the configured contract, classified as `resolveReadAddress` describes. */
  private async _probeReadAddress(): Promise<ReadAddress> {
    const configured = this._contractAddress;
    const iface = new ethers.Interface(SELLER_FACADE_PROBE_ABI);
    let raw: string;
    try {
      raw = await this._provider.call({ to: configured, data: iface.encodeFunctionData('channelsAddress') });
    } catch (err) {
      // A revert: the contract doesn't implement the selector, so no facade.
      // Anything else failed on every backend: unresolved.
      return { address: configured, resolved: isContractRevert(err) };
    }
    // Treat any non-66-char response (including `0x`, tuples, malformed
    // payloads) as "selector not implemented": no facade.
    if (typeof raw !== 'string' || raw.length !== 66) {
      return { address: configured, resolved: true };
    }
    const [underlying] = iface.decodeFunctionResult('channelsAddress', raw) as unknown as [string];
    const address = underlying.toLowerCase() === configured.toLowerCase() ? configured : underlying;
    return { address, resolved: true };
  }

  /** The underlying channels address only. Triggers the probe if not yet resolved. */
  get readAddress(): Promise<string> {
    return this.resolveReadAddress().then(({ address }) => address);
  }

  async reserve(
    signer: AbstractSigner,
    buyer: string,
    salt: string,
    maxAmount: bigint,
    deadline: bigint,
    buyerSig: string,
  ): Promise<string> {
    return this._execWrite(
      signer, CHANNELS_ABI, 'reserve',
      buyer, salt, maxAmount, deadline, buyerSig,
    );
  }

  async settle(
    signer: AbstractSigner,
    channelId: string,
    cumulativeAmount: bigint,
    metadata: string,
    buyerSig: string,
  ): Promise<string> {
    return this._execWrite(
      signer, CHANNELS_ABI, 'settle',
      channelId, cumulativeAmount, metadata, buyerSig,
    );
  }

  async close(
    signer: AbstractSigner,
    channelId: string,
    finalAmount: bigint,
    metadata: string,
    buyerSig: string,
  ): Promise<string> {
    return this._execWrite(
      signer, CHANNELS_ABI, 'close',
      channelId, finalAmount, metadata, buyerSig,
    );
  }

  async topUp(
    signer: AbstractSigner,
    channelId: string,
    cumulativeAmount: bigint,
    metadata: string,
    spendingSig: string,
    newMaxAmount: bigint,
    deadline: bigint,
    reserveSig: string,
  ): Promise<string> {
    return this._execWrite(
      signer, CHANNELS_ABI, 'topUp',
      channelId, cumulativeAmount, metadata, spendingSig, newMaxAmount, deadline, reserveSig,
    );
  }

  async requestClose(signer: AbstractSigner, channelId: string): Promise<string> {
    return this._execWrite(signer, CHANNELS_ABI, 'requestClose', channelId);
  }

  async withdraw(signer: AbstractSigner, channelId: string): Promise<string> {
    return this._execWrite(signer, CHANNELS_ABI, 'withdraw', channelId);
  }

  /** The channel as of the latest block, or as of the block with this hash: an RPC that does not have that one fails the read. */
  async getSession(channelId: string, blockHash?: string): Promise<ChannelInfo> {
    const result = blockHash === undefined
      ? await new Contract(await this.readAddress, CHANNELS_ABI, this._provider).getFunction('channels')(channelId)
      : await this._channelAt(channelId, blockHash);
    return {
      buyer: result[0],
      seller: result[1],
      deposit: result[2],
      settled: result[3],
      metadataHash: result[4],
      deadline: result[5],
      settledAt: result[6],
      closeRequestedAt: result[7],
      status: Number(result[8]),
    };
  }

  /** Names the block as EIP-1898 says. ethers would send the bare hash, which an RPC that follows the standard refuses. */
  private async _channelAt(channelId: string, blockHash: string): Promise<ethers.Result> {
    const iface = new ethers.Interface(CHANNELS_ABI);
    const raw = await (this._provider as AbstractProvider & Pick<JsonRpcProvider, 'send'>).send('eth_call', [
      { to: await this.readAddress, data: iface.encodeFunctionData('channels', [channelId]) },
      { blockHash, requireCanonical: true },
    ]) as string;
    return iface.decodeFunctionResult('channels', raw);
  }

  /** The newest block that cannot be reorganized away, with its own time: the clock the contract checks deadlines against. */
  getFinalizedBlock(): Promise<BlockRead> {
    return this._readBlock('finalized');
  }

  /** The newest block an RPC has, which can still be reorganized away. */
  getLatestBlock(): Promise<BlockRead> {
    return this._readBlock('latest');
  }

  private async _readBlock(tag: 'finalized' | 'latest'): Promise<BlockRead> {
    const block = await this._provider.getBlock(tag);
    if (!block || !isHexString(block.hash, 32)) throw new Error(`The ${tag} block could not be read`);
    return { number: block.number, hash: block.hash, timeSec: block.timestamp };
  }

  async domainSeparator(): Promise<string> {
    const contract = new Contract(await this.readAddress, CHANNELS_ABI, this._provider);
    return contract.getFunction('domainSeparator')() as Promise<string>;
  }

  async getFirstSignCap(): Promise<bigint> {
    const contract = new Contract(await this.readAddress, CHANNELS_ABI, this._provider);
    return contract.getFunction('FIRST_SIGN_CAP')() as Promise<bigint>;
  }

  async getTopUpSettledThresholdBps(): Promise<bigint> {
    const contract = new Contract(await this.readAddress, CHANNELS_ABI, this._provider);
    return contract.getFunction('TOP_UP_SETTLED_THRESHOLD_BPS')() as Promise<bigint>;
  }

  async computeChannelId(buyer: string, seller: string, salt: string): Promise<string> {
    const contract = new Contract(await this.readAddress, CHANNELS_ABI, this._provider);
    return contract.getFunction('computeChannelId')(buyer, seller, salt) as Promise<string>;
  }

  async getAgentStats(agentId: number): Promise<AgentStats> {
    const contract = new Contract(await this.readAddress, CHANNELS_ABI, this._provider);
    const result = await contract.getFunction('getAgentStats')(agentId);
    return {
      channelCount: Number(result[0]),
      ghostCount: Number(result[1]),
      totalVolumeUsdc: result[2] as bigint,
      lastSettledAt: Number(result[3]),
    };
  }

  /**
   * Query CloseRequested events from the underlying AntseedChannels contract.
   * Returns matching events between fromBlock and toBlock (inclusive).
   */
  async getCloseRequestedEvents(fromBlock: number | 'latest', toBlock: number | 'latest' = 'latest'): Promise<CloseRequestedEvent[]> {
    const iface = new ethers.Interface(CHANNELS_ABI);
    const eventTopic = iface.getEvent('CloseRequested')!.topicHash;

    const logs = await this._provider.getLogs({
      address: await this.readAddress,
      topics: [eventTopic],
      fromBlock,
      toBlock,
    });

    return logs.map((log) => ({
      channelId: log.topics[1]!,
      buyer: ethers.getAddress('0x' + log.topics[2]!.slice(26)),
    }));
  }

  /**
   * Get the current block number from the provider.
   */
  async getBlockNumber(): Promise<number> {
    return this._provider.getBlockNumber();
  }
}
