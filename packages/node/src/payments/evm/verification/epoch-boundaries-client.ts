import { encodeRlp, FallbackProvider, getAddress, keccak256, toBeArray, type AbstractProvider, type AbstractSigner } from 'ethers';
import { VerificationContractClient, big, type VerificationContractClientConfig, type VerificationWriteResult } from './contract-client.js';

/**
 * `AntseedEpochBoundaries`: the first block of each epoch, proven from two RLP block headers (the first
 * block at or after the epoch's start time and its parent) against a canonical block hash. The hash is
 * provable for 256 blocks through `blockhash`, for 8,191 blocks through the EIP-2935 history contract
 * where the chain has it, and after that only through a configured blockhash store.
 */
export const EPOCH_BOUNDARIES_ABI = [
  'function blockhashStore() view returns (address)',
  'function currentEpoch() view returns (uint256)',
  'function emissionsGate() view returns (address)',
  'function epochDuration() view returns (uint256)',
  'function epochPeriod(uint256 epoch) view returns (uint64 startBlock, uint64 endBlock)',
  'function epochStartBlock(uint256 epoch) view returns (uint64)',
  'function epochStartBlockHash(uint256 epoch) view returns (bytes32)',
  'function epochStartTime(uint256 epoch) view returns (uint256)',
  'function genesis() view returns (uint256)',
  'function recordEpochStartBlock(uint256 epoch, bytes firstHeader, bytes previousHeader)',
  'event EpochStartBlockRecorded(uint256 indexed epoch, uint64 blockNumber, bytes32 blockHash, address recorder)',
  'error EpochStartBlockConflict(uint256 epoch, uint64 recorded)',
  'error HeaderParentMismatch()',
  'error InvalidAddress()',
  'error InvalidHeader()',
  'error InvalidValue()',
  'error NonCanonicalBlock(uint64 blockNumber)',
  'error NotEpochBoundary(uint256 epochStartTime)',
] as const;

/** A block as `eth_getBlockByNumber` returns it (hex quantities), with the fields a header hashes. */
export interface RpcBlockHeader {
  hash: string;
  parentHash: string;
  sha3Uncles: string;
  miner: string;
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
  logsBloom: string;
  difficulty: string;
  number: string;
  gasLimit: string;
  gasUsed: string;
  timestamp: string;
  extraData: string;
  mixHash: string;
  nonce: string;
  baseFeePerGas?: string | null;
  withdrawalsRoot?: string | null;
  blobGasUsed?: string | null;
  excessBlobGas?: string | null;
  parentBeaconBlockRoot?: string | null;
  requestsHash?: string | null;
}

/** RLP of a quantity: its minimal big-endian bytes, empty for zero. */
function quantity(value: string): Uint8Array {
  const number = BigInt(value);
  return number === 0n ? new Uint8Array() : toBeArray(number);
}

/** Header fields after `nonce`, in fork order; a field is present only when every earlier one is. */
const OPTIONAL_FIELDS = [
  ['baseFeePerGas', 'quantity'],
  ['withdrawalsRoot', 'bytes'],
  ['blobGasUsed', 'quantity'],
  ['excessBlobGas', 'quantity'],
  ['parentBeaconBlockRoot', 'bytes'],
  ['requestsHash', 'bytes'],
] as const;

/**
 * The canonical RLP encoding of a block header, from the RPC's view of the block, checked against the
 * block's own hash: a node that returns fields this encoder does not know fails here, never on chain.
 */
export function encodeBlockHeader(block: RpcBlockHeader): string {
  const fields: Array<string | Uint8Array> = [
    block.parentHash,
    block.sha3Uncles,
    block.miner,
    block.stateRoot,
    block.transactionsRoot,
    block.receiptsRoot,
    block.logsBloom,
    quantity(block.difficulty),
    quantity(block.number),
    quantity(block.gasLimit),
    quantity(block.gasUsed),
    quantity(block.timestamp),
    block.extraData,
    block.mixHash,
    block.nonce,
  ];
  for (const [name, kind] of OPTIONAL_FIELDS) {
    const value = block[name];
    if (value === undefined || value === null) break;
    fields.push(kind === 'quantity' ? quantity(value) : value);
  }
  const encoded = encodeRlp(fields);
  if (keccak256(encoded) !== block.hash.toLowerCase()) {
    throw new Error(`block ${BigInt(block.number)}: the encoded header does not hash to the block hash ${block.hash}; the RPC returns header fields this encoder does not know`);
  }
  return encoded;
}

interface RawRpcSender { send(method: string, params: unknown[]): Promise<unknown> }

function canSend(provider: unknown): provider is RawRpcSender {
  return typeof (provider as Partial<RawRpcSender> | null)?.send === 'function';
}

/**
 * A raw JSON-RPC request. A `JsonRpcProvider` sends it itself; a `FallbackProvider` (several RPC URLs) has
 * no `send`, so its backends are asked in priority order, and a backend that fails or does not have the
 * answer yet (null, a lagging node) passes the request to the next one.
 */
export async function sendRawRpc(provider: AbstractProvider | RawRpcSender, method: string, params: unknown[]): Promise<unknown> {
  if (canSend(provider)) return provider.send(method, params);
  if (!(provider instanceof FallbackProvider)) throw new Error(`the RPC provider cannot send ${method}`);
  const backends = [...provider.providerConfigs].sort((left, right) => left.priority - right.priority);
  let firstError: unknown;
  for (const { provider: backend } of backends) {
    try {
      const result = await sendRawRpc(backend, method, params);
      if (result !== null && result !== undefined) return result;
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== undefined) throw firstError;
  return null;
}

/** Reads a block's header fields with `eth_getBlockByNumber`, through any provider (`sendRawRpc`). */
export async function fetchBlockHeader(
  provider: AbstractProvider | RawRpcSender,
  blockNumber: number | bigint,
): Promise<RpcBlockHeader> {
  const block = await sendRawRpc(provider, 'eth_getBlockByNumber', [`0x${BigInt(blockNumber).toString(16)}`, false]) as RpcBlockHeader | null;
  if (!block) throw new Error(`block ${blockNumber} is unavailable`);
  return block;
}

export interface EpochBoundaryProof {
  epoch: bigint;
  blockNumber: bigint;
  blockHash: string;
  firstHeader: string;
  previousHeader: string;
}

export class EpochBoundariesClient extends VerificationContractClient {
  constructor(config: VerificationContractClientConfig) {
    super(config, EPOCH_BOUNDARIES_ABI);
  }

  async currentEpoch(): Promise<bigint> { return this.readOne<bigint>('currentEpoch'); }
  async emissionsGate(): Promise<string> { return getAddress(await this.readOne<string>('emissionsGate')); }
  async blockhashStore(): Promise<string> { return getAddress(await this.readOne<string>('blockhashStore')); }
  async epochStartTime(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('epochStartTime', big(epoch)); }
  /** The recorded first block of `epoch`; 0 when not recorded. */
  async epochStartBlock(epoch: number | bigint): Promise<bigint> { return this.readOne<bigint>('epochStartBlock', big(epoch)); }
  async epochStartBlockHash(epoch: number | bigint): Promise<string> { return this.readOne<string>('epochStartBlockHash', big(epoch)); }
  /** `epoch`'s blocks, inclusive; `endBlock` is 0 until the next epoch's start is recorded too. */
  async epochPeriod(epoch: number | bigint): Promise<{ startBlock: bigint; endBlock: bigint }> {
    const [startBlock, endBlock] = await this.read('epochPeriod', big(epoch));
    return { startBlock: BigInt(startBlock), endBlock: BigInt(endBlock) };
  }

  /** The first block whose timestamp is at or after `timestamp` (binary search); null when the head is earlier. */
  async firstBlockAtOrAfter(timestamp: bigint, floor = 0): Promise<bigint | null> {
    const provider = this._provider;
    let high = await provider.getBlockNumber();
    const head = await provider.getBlock(high);
    if (!head) throw new Error(`block ${high} (the chain head) is unavailable`);
    if (BigInt(head.timestamp) < timestamp) return null;
    let low = floor;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const block = await provider.getBlock(middle);
      if (!block) throw new Error(`block ${middle} is unavailable`);
      if (BigInt(block.timestamp) < timestamp) low = middle + 1;
      else high = middle;
    }
    return BigInt(low);
  }

  /**
   * The two headers that prove `epoch`'s first block, each encoded and checked against its block hash
   * locally; null while no block of the epoch exists yet.
   */
  async buildBoundaryProof(epoch: number | bigint): Promise<EpochBoundaryProof | null> {
    const start = await this.epochStartTime(epoch);
    const first = await this.firstBlockAtOrAfter(start);
    if (first === null || first === 0n) return null;
    const [firstBlock, previousBlock] = await Promise.all([fetchBlockHeader(this._provider, first), fetchBlockHeader(this._provider, first - 1n)]);
    if (BigInt(previousBlock.timestamp) >= start) throw new Error(`block ${first - 1n} is not before the start of epoch ${epoch}`);
    if (firstBlock.parentHash.toLowerCase() !== previousBlock.hash.toLowerCase()) throw new Error(`block ${first}'s parent is not block ${first - 1n} on this RPC`);
    return {
      epoch: big(epoch),
      blockNumber: first,
      blockHash: firstBlock.hash.toLowerCase(),
      firstHeader: encodeBlockHeader(firstBlock),
      previousHeader: encodeBlockHeader(previousBlock),
    };
  }

  recordEpochStartBlock(signer: AbstractSigner, proof: Pick<EpochBoundaryProof, 'epoch' | 'firstHeader' | 'previousHeader'>): Promise<VerificationWriteResult> {
    return this.write(signer, 'recordEpochStartBlock', proof.epoch, proof.firstHeader, proof.previousHeader);
  }
}
