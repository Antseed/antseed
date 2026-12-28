import {
  Contract,
  EventLog,
  Interface,
  isError,
  type AbstractSigner,
  type ContractEventName,
  type InterfaceAbi,
  type LogDescription,
  type Result,
  type TypedDataDomain,
} from 'ethers';
import { BaseEvmClient } from '../base-evm-client.js';
import { queryInBlockChunks, resolveScanFromBlock } from '../block-range.js';

/** What every V2 verification client is built from. */
export interface VerificationContractClientConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  contractAddress: string;
  evmChainId?: number;
  /** Block the V2 verification contracts were deployed at: the default floor of event scans. */
  deploymentBlock?: number;
  /** Most blocks per `eth_getLogs` window (default 10k). */
  logQueryChunkBlocks?: number;
  /** Longest a write waits for its receipt before it throws `ReceiptWaitTimeoutError`; unset waits until it mines. */
  receiptWaitLimitMs?: number;
}

/** A mined write: its hash, block and the logs this contract emitted in it, decoded. */
export interface VerificationWriteResult {
  hash: string;
  blockNumber: number;
  logs: LogDescription[];
}

/**
 * The custom error a revert carries, by name (`SelfAudit`, `EpochChanged`, ...), when `abi` declares it;
 * null when the error is not a revert of a known error.
 */
export function revertErrorName(error: unknown, iface: Interface): string | null {
  if (!isError(error, 'CALL_EXCEPTION')) return null;
  if (error.revert?.name) return error.revert.name;
  const data = error.data;
  if (typeof data !== 'string' || data.length < 10) return null;
  try {
    return iface.parseError(data)?.name ?? null;
  } catch {
    return null;
  }
}

/** The EIP-712 domain of audits signed for one module: the modules differ in address only. */
export function makeVerificationDomain(chainId: number | bigint, moduleAddress: string): TypedDataDomain {
  return { name: 'AntseedVerification', version: '1', chainId, verifyingContract: moduleAddress };
}

/**
 * Base of the V2 verification clients: one contract, read without ethers' read cache (a publisher reads
 * right before and right after its own transaction), writes that return their decoded logs, `eth_call`
 * simulation from a given sender and chunked event scans.
 */
export abstract class VerificationContractClient extends BaseEvmClient {
  readonly iface: Interface;
  private readonly _abi: InterfaceAbi;
  private _instance: Contract | null = null;
  protected readonly _deploymentBlock: number | undefined;
  private readonly _logQueryChunkBlocks: number | undefined;

  protected constructor(config: VerificationContractClientConfig, abi: InterfaceAbi) {
    super(config.rpcUrl, config.contractAddress, config.fallbackRpcUrls, config.evmChainId, {
      cacheTimeout: -1,
      ...(config.receiptWaitLimitMs === undefined ? {} : { receiptWaitLimitMs: config.receiptWaitLimitMs }),
    });
    this._abi = abi;
    this.iface = new Interface(abi);
    this._deploymentBlock = config.deploymentBlock;
    this._logQueryChunkBlocks = config.logQueryChunkBlocks;
  }

  override withProvider(provider: Parameters<BaseEvmClient['withProvider']>[0]): this {
    this._instance = null;
    return super.withProvider(provider);
  }

  get deploymentBlock(): number | undefined {
    return this._deploymentBlock;
  }

  protected contract(): Contract {
    this._instance ??= new Contract(this._contractAddress, this._abi, this._provider);
    return this._instance;
  }

  /** The EIP-712 domain of the audits signed for this contract. */
  async signingDomain(): Promise<TypedDataDomain> {
    return makeVerificationDomain((await this._provider.getNetwork()).chainId, this._contractAddress);
  }

  /** The chain head's block number on this client's RPC. */
  async latestBlockNumber(): Promise<bigint> {
    return BigInt(await this._provider.getBlockNumber());
  }

  /** The first block at or above `floor` whose timestamp is at or after `timestamp` (binary search); null when the head is earlier. */
  async firstBlockAtOrAfter(timestamp: bigint, floor = 0): Promise<bigint | null> {
    const provider = this._provider;
    let high = await provider.getBlockNumber();
    const head = await provider.getBlock(high);
    if (!head) throw new Error(`block ${high} (the chain head) is unavailable`);
    if (BigInt(head.timestamp) < timestamp || floor > high) return null;
    let low = Math.max(0, floor);
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const block = await provider.getBlock(middle);
      if (!block) throw new Error(`block ${middle} is unavailable`);
      if (BigInt(block.timestamp) < timestamp) low = middle + 1;
      else high = middle;
    }
    return BigInt(low);
  }

  /** A view call's decoded result. */
  protected async read(method: string, ...args: unknown[]): Promise<Result> {
    const data = await this._provider.call({ to: this._contractAddress, data: this.iface.encodeFunctionData(method, args) });
    return this.iface.decodeFunctionResult(method, data);
  }

  /** The single value a view returns. */
  protected async readOne<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    return (await this.read(method, ...args))[0] as T;
  }

  /**
   * Runs `method` as `from` would send it, at the latest block, without sending it: the decoded
   * result, or the revert (custom errors decoded by `revertErrorName`).
   */
  async simulate(from: string, method: string, ...args: unknown[]): Promise<Result> {
    const data = this.iface.encodeFunctionData(method, args);
    const returned = await this._provider.call({ to: this._contractAddress, from, data });
    return this.iface.decodeFunctionResult(method, returned);
  }

  /** Sends `method` from `signer`, waits for it to mine and returns this contract's decoded logs. */
  protected async write(signer: AbstractSigner, method: string, ...args: unknown[]): Promise<VerificationWriteResult> {
    const receipt = await this._execWriteReceipt(signer, this._abi, method, ...args);
    const target = this._contractAddress.toLowerCase();
    const logs = receipt.logs.flatMap((log) => {
      if (log.address.toLowerCase() !== target) return [];
      try {
        const parsed = this.iface.parseLog({ topics: [...log.topics], data: log.data });
        return parsed ? [parsed] : [];
      } catch {
        return [];
      }
    });
    return { hash: receipt.hash, blockNumber: receipt.blockNumber, logs };
  }

  /** The custom error name of a revert of this contract, or null. */
  errorName(error: unknown): string | null {
    return revertErrorName(error, this.iface);
  }

  /** Logs of `event` (with indexed `filter` arguments) in bounded windows, from the deployment block by default. */
  protected async queryEvents(
    event: string,
    filter: unknown[],
    fromBlock: number | undefined,
    toBlock: number | 'latest' = 'latest',
  ): Promise<EventLog[]> {
    const contract = this.contract();
    const factory = contract.filters[event];
    if (!factory) throw new Error(`${event} is missing from the ABI`);
    const from = resolveScanFromBlock(fromBlock, this._deploymentBlock, 'verification contract');
    const openEnded = toBlock === 'latest';
    const to = openEnded ? await this._provider.getBlockNumber() : toBlock;
    const logs = await queryInBlockChunks(
      from,
      to,
      (start, end) => contract.queryFilter(factory(...filter) as ContractEventName, start, end),
      { chunkBlocks: this._logQueryChunkBlocks, openEnded, resolveLatestBlock: () => this._provider.getBlockNumber() },
    );
    return logs
      .filter((log): log is EventLog => log instanceof EventLog)
      .sort((left, right) => left.blockNumber - right.blockNumber || left.index - right.index);
  }
}

/** `value` as a bigint, for epoch and agent arguments given as number or bigint. */
export function big(value: number | bigint): bigint {
  return typeof value === 'bigint' ? value : BigInt(value);
}

/** Strictly ascending numeric order of two 0x hex values (addresses, hashes). */
export function compareHex(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}
