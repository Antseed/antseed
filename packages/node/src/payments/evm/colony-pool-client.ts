import { AbiCoder, Contract, Interface, getBytes, id, keccak256, type AbstractProvider, type AbstractSigner } from 'ethers';
import { COLONY_POOL_CLAIM_FRAGMENTS, MAX_EPOCHS_PER_CLAIM, epochBatches } from '@antseed/protocol/colony-pool';
import { BaseEvmClient } from './base-evm-client.js';

export { MAX_EPOCHS_PER_CLAIM, epochBatches };

export interface ColonyPoolClientConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  contractAddress: string;
  evmChainId?: number;
}

export const COLONY_POOL_ABI = [
  // The payout and claim calls the browser pages send too (@antseed/wallet-config/abis).
  ...COLONY_POOL_CLAIM_FRAGMENTS,
  'function releaseHeld(bytes32 channelId) external',
  'function releaseHeldFrom(address channelsContract, bytes32 channelId) external',
  'function attributeHeld(bytes32 channelId, uint128 cumulativeAmount, bytes metadata, bytes buyerSig) external',
  'function attributeHeldFrom(address channelsContract, bytes32 channelId, uint128 cumulativeAmount, bytes metadata, bytes buyerSig) external',
  'function heldReleaseAt(bytes32 channelId) external view returns (uint256)',
  'function HELD_CLAIM_WINDOW() external view returns (uint256)',
  'function emissionsSource(address emissions) external view returns (bool)',
  'function emissionsSourceCount() external view returns (uint256)',
  'function emissionsSourceAt(uint256 index) external view returns (address)',
  'function unpulledEpochCount() external view returns (uint256)',
  'function unpulledEpochAt(uint256 index) external view returns (address source, uint256 epoch)',
  'function epochUnpulled(address source, uint256 epoch) external view returns (bool)',
  'function usdcBalance(address account) external view returns (uint256)',
  'function pendingAnts(address account, address emissions, uint256[] epochs) external view returns (uint256)',
  'function antsOwed(address account) external view returns (uint256)',
  'function heldUnattributed(bytes32 channelId) external view returns (uint256 gross, uint256 net)',
  'function heldUnattributedFrom(address channelsContract, bytes32 channelId) external view returns (uint256 gross, uint256 net)',
  'function epochAnts(address emissions, uint256 epoch) external view returns (uint256)',
  'function epochWeight(address emissions, uint256 epoch, address account) external view returns (uint256)',
  'function epochTotalWeight(address emissions, uint256 epoch) external view returns (uint256)',
  'function operatorFeeBps() external view returns (uint256)',
  'function epochOperatorFeeBps(address emissions, uint256 epoch) external view returns (uint256)',
  'function operatorFeeRecipient() external view returns (address)',
  'function remainderRecipient() external view returns (address)',
  'function payoutNonce(address worker) external view returns (uint256)',
  'function workerCredit(bytes32 channelId, address worker) external view returns (uint128 settled, uint128 credited)',
  'function antsTransferable() external view returns (bool)',
  'function registry() external view returns (address)',
  'event HeldReleaseScheduled(bytes32 indexed channelId, uint256 releaseAt)',
  'event HeldReleased(bytes32 indexed channelId, uint256 net)',
  'event EpochUnpulled(address indexed emissions, uint256 indexed epoch)',
  'event EpochPulled(address indexed emissions, uint256 indexed epoch)',
  'error ChannelStillActive()',
  'error HeldStillClaimable(uint256 releaseAt)',
  'error NothingToClaim()',
  'error InvalidSignature()',
  'error NotOperator()',
  'error EmissionsNotPulled(address emissions, uint256 epoch)',
  'error UnknownEmissionsSource()',
] as const;

const POOL_FACTORY = new Interface(['function isPool(address pool) external view returns (bool)']);

/**
 * Whether the AntseedColonyPoolFactory at `factory` created `pool`, so the pool
 * was deployed from the published creation code. False when `factory` holds no
 * contract; a failed read throws.
 */
export async function isColonyPool(provider: AbstractProvider, factory: string, pool: string): Promise<boolean> {
  const answer = await provider.call({ to: factory, data: POOL_FACTORY.encodeFunctionData('isPool', [pool]) });
  return answer !== '0x' && Boolean(POOL_FACTORY.decodeFunctionResult('isPool', answer)[0]);
}

const PAYOUT_TAG = id('antseed-worker-payout/v1');

/** The 32 bytes a worker signs (EIP-191) for `AntseedColonyPool.setPayout`. */
function workerPayoutDigest(
  chainId: number, pool: string, worker: string, payout: string, nonce: bigint, deadline: number,
): string {
  return keccak256(AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint256', 'address', 'address', 'address', 'uint256', 'uint256'],
    [PAYOUT_TAG, chainId, pool, worker, payout, nonce, deadline],
  ));
}

const POOL_ERRORS = new Interface(COLONY_POOL_ABI);
const REGISTRY_ABI = ['function channels() external view returns (address)'] as const;

/** The pool's custom error a failed call reverted with (name and args), or null when it carries none. */
function poolRevert(err: unknown): { name: string; args: readonly unknown[] } | null {
  const e = err as { revert?: { name: string; args: readonly unknown[] }; data?: unknown; info?: { error?: { data?: unknown } } } | null;
  if (e?.revert?.name) return e.revert;
  for (const data of [e?.data, e?.info?.error?.data]) {
    if (typeof data !== 'string' || data.length < 10) continue;
    try {
      const parsed = POOL_ERRORS.parseError(data);
      if (parsed) return { name: parsed.name, args: [...parsed.args] };
    } catch {
      // Not one of the pool's errors.
    }
  }
  return null;
}

/** `attributeHeld` refused the sender: only the pool's operators pay worker tails from held funds. */
export class NotPoolOperatorError extends Error {
  constructor(readonly sender: string) {
    super(`${sender} is not an operator of the colony pool`);
    this.name = 'NotPoolOperatorError';
  }
}

/** A buyer-signed SpendingAuth whose metadata may carry a worker tail. */
export interface PoolTailAuth {
  cumulativeAmount: bigint;
  metadata: string;
  signature: string;
}

/** A worker's signed instruction to pay its earnings to `payout` (see AntseedColonyPool.setPayout). */
export interface WorkerPayoutAuthorization {
  chainId: number;
  pool: string;
  worker: string;
  payout: string;
  deadline: number;
  signature: string;
}

const LINK_PREFIX = 'antseed-link:';

/** The `antseed-link:<base64url JSON>` code the ANTS dashboard submits (Rewards → Link a Mac). */
export function encodeWorkerPayoutLink(authorization: WorkerPayoutAuthorization): string {
  const { chainId, pool, worker, payout, deadline, signature } = authorization;
  return LINK_PREFIX + Buffer.from(JSON.stringify({ chainId, pool, worker, payout, deadline, signature }), 'utf-8').toString('base64url');
}

/** Parse the `antseed-link:<base64url JSON>` code the Mac app copies. Returns null when malformed. */
export function parseWorkerPayoutLink(code: string): WorkerPayoutAuthorization | null {
  const trimmed = code.trim();
  if (!trimmed.startsWith(LINK_PREFIX)) return null;
  try {
    const value = JSON.parse(Buffer.from(trimmed.slice(LINK_PREFIX.length), 'base64url').toString('utf-8')) as Partial<WorkerPayoutAuthorization>;
    const isAddress = (a: unknown): a is string => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
    if (!isAddress(value.pool) || !isAddress(value.worker) || !isAddress(value.payout)) return null;
    if (typeof value.chainId !== 'number' || typeof value.deadline !== 'number') return null;
    if (typeof value.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(value.signature)) return null;
    return value as WorkerPayoutAuthorization;
  } catch {
    return null;
  }
}

/** AntseedColonyPool: what a worker (or its payout wallet) is owed, and the calls to claim it. */
export class ColonyPoolClient extends BaseEvmClient {
  /** The pool's registry: immutable in the contract, so read once. */
  private _registry: string | undefined;

  constructor(config: ColonyPoolClientConfig) {
    super(config.rpcUrl, config.contractAddress, config.fallbackRpcUrls, config.evmChainId);
  }

  private read(): Contract {
    return new Contract(this._contractAddress, COLONY_POOL_ABI, this._provider);
  }

  async usdcBalance(account: string): Promise<bigint> {
    return this.read().getFunction('usdcBalance')(account);
  }

  /** ANTS `account` can claim now for funded `epochs` of the emissions contract `emissions`. */
  async pendingAnts(account: string, emissions: string, epochs: number[]): Promise<bigint> {
    if (epochs.length === 0) return 0n;
    return this.read().getFunction('pendingAnts')(account, emissions, epochs);
  }

  /**
   * ANTS the pool owes `account` outright, not by epoch weight: the operator
   * fee, and the emissions of an epoch the pool credited no USDC in.
   */
  async antsOwed(account: string): Promise<bigint> {
    return this.read().getFunction('antsOwed')(account);
  }

  /** What a channel settled without a worker attribution and still holds (channel units, and the net USDC they paid). */
  async heldUnattributed(channelId: string): Promise<{ gross: bigint; net: bigint }> {
    const [gross, net] = await this.read().getFunction('heldUnattributed')(channelId) as [bigint, bigint];
    return { gross, net };
  }

  /** `heldUnattributed` for a channel of the AntseedChannels contract at `channelsAddress`, which the registry may have replaced. */
  async heldUnattributedFrom(channelsAddress: string, channelId: string): Promise<{ gross: bigint; net: bigint }> {
    const [gross, net] = await this.read().getFunction('heldUnattributedFrom')(channelsAddress, channelId) as [bigint, bigint];
    return { gross, net };
  }

  /** The ANTS the pool pulled for `epoch` of `emissions` that its workers share by weight. */
  async epochAnts(emissions: string, epoch: number): Promise<bigint> {
    return this.read().getFunction('epochAnts')(emissions, epoch);
  }

  /** The account's credited weight in `epoch` of `emissions` (its share of that epoch's ANTS). */
  async epochWeight(emissions: string, epoch: number, account: string): Promise<bigint> {
    return this.read().getFunction('epochWeight')(emissions, epoch, account);
  }

  /**
   * What this pool settled on the channel and paid `worker` there, and the
   * channel units it holds settled but unattributed (which a later settlement
   * can pay attribution from), all read at one block, with from when anyone
   * may release what it holds to the remainder recipient (`heldReleaseAt`,
   * unix seconds; 0 when not scheduled or unread). null when no contract is deployed at the address: a
   * seller that pays its workers from its own address, with no credit
   * on-chain to read.
   */
  async workerCredit(channelId: string, worker: string): Promise<{ settled: bigint; credited: bigint; held: bigint; heldReleaseAt: bigint } | null>;
  /**
   * The same for a channel of the Channels contract at `channelsAddress` (the
   * one the buyer's payment is signed for): 'other-channels' when, at that
   * block, the registry names another Channels contract. `workerCredit` and
   * `heldReleaseAt` read only the current one's channels, so under a replaced
   * Channels contract the pool's figures are not this channel's.
   */
  async workerCredit(channelId: string, worker: string, channelsAddress: string): Promise<{ settled: bigint; credited: bigint; held: bigint; heldReleaseAt: bigint } | null | 'other-channels'>;
  async workerCredit(channelId: string, worker: string, channelsAddress?: string): Promise<{ settled: bigint; credited: bigint; held: bigint; heldReleaseAt: bigint } | null | 'other-channels'> {
    try {
      const blockTag = await this._provider.getBlockNumber();
      const contract = this.read();
      const [[settled, credited], [held], heldReleaseAt, current] = await Promise.all([
        contract.getFunction('workerCredit')(channelId, worker, { blockTag }) as Promise<[bigint, bigint]>,
        (channelsAddress
          ? contract.getFunction('heldUnattributedFrom')(channelsAddress, channelId, { blockTag })
          : contract.getFunction('heldUnattributed')(channelId, { blockTag })) as Promise<[bigint, bigint]>,
        // Only informs what a worker is told: a pool without it still reports its credit.
        (contract.getFunction('heldReleaseAt')(channelId, { blockTag }) as Promise<bigint>).catch(() => 0n),
        channelsAddress ? this.currentChannels(blockTag) : Promise.resolve(null),
      ]);
      if (channelsAddress && current!.toLowerCase() !== channelsAddress.toLowerCase()) return 'other-channels';
      return { settled, credited, held, heldReleaseAt };
    } catch (err) {
      if (await this._provider.getCode(this._contractAddress) === '0x') return null;
      throw err;
    }
  }

  /** The Channels contract the pool's registry names at `blockTag`: the one its unscoped getters read. */
  private async currentChannels(blockTag: number): Promise<string> {
    const registry = this._registry ??= await (this.read().getFunction('registry')() as Promise<string>);
    return new Contract(registry, REGISTRY_ABI, this._provider).getFunction('channels')({ blockTag }) as Promise<string>;
  }

  /**
   * When `releaseHeld` may give what `channelId` (current Channels contract)
   * holds to the remainder recipient, unix seconds. It only makes that
   * releasable: until a release goes through, the pool's operator can still
   * pay worker tails from it (`attributeHeld`). 0 while the channel is open
   * or its end was not seen yet.
   */
  async heldReleaseAt(channelId: string): Promise<bigint> {
    return this.read().getFunction('heldReleaseAt')(channelId) as Promise<bigint>;
  }

  /**
   * Until when `releaseHeldFrom` would refuse (`HeldStillClaimable`): unix
   * seconds, or null when a release would go through now. Read by simulating
   * it, so it works under a Channels contract the registry replaced too.
   */
  async heldClaimableUntil(channelsAddress: string, channelId: string): Promise<bigint | null> {
    try {
      await this.read().getFunction('releaseHeldFrom').staticCall(channelsAddress, channelId);
      return null;
    } catch (err) {
      const revert = poolRevert(err);
      if (revert?.name === 'HeldStillClaimable') return BigInt(revert.args[0] as bigint);
      throw err;
    }
  }

  /**
   * Whether `attributeHeldFrom` with `auth`, sent from `from`, would credit a
   * worker now: false when its tail pays nothing more from what the channel
   * holds, or it is not the buyer's. Read by simulating it. Throws
   * `NotPoolOperatorError` when `from` is not one of the pool's operators.
   */
  async attributeHeldWouldPay(from: string, channelsAddress: string, channelId: string, auth: PoolTailAuth): Promise<boolean> {
    try {
      await this.read().getFunction('attributeHeldFrom').staticCall(
        channelsAddress, channelId, auth.cumulativeAmount, auth.metadata, auth.signature, { from },
      );
      return true;
    } catch (err) {
      const name = poolRevert(err)?.name;
      if (name === 'NothingToClaim' || name === 'InvalidSignature') return false;
      if (name === 'NotOperator') throw new NotPoolOperatorError(from);
      throw err;
    }
  }

  /** Whether the pool can send ANTS yet: false while the token's transfers are closed and the pool isn't whitelisted. */
  async antsTransferable(): Promise<boolean> {
    return this.read().getFunction('antsTransferable')() as Promise<boolean>;
  }

  async payoutOf(worker: string): Promise<string> {
    return this.read().getFunction('payoutOf')(worker);
  }

  async claimUsdc(signer: AbstractSigner): Promise<string> {
    return this._execWrite(signer, COLONY_POOL_ABI, 'claimUsdc');
  }

  /**
   * Pull the pool's seller emissions for finished `epochs` of `emissions` into
   * the contract (anyone may call). `emissions` is the registry's current
   * emissions contract or one the pool settled under and the registry may
   * since have replaced (`emissionsSource`; `unpulledEpochAt` lists what it
   * still has to pull); any other reverts `UnknownEmissionsSource`.
   */
  async claimEpochEmissions(signer: AbstractSigner, emissions: string, epochs: number[]): Promise<string> {
    return this._execWrite(signer, COLONY_POOL_ABI, 'claimEpochEmissions', emissions, epochs);
  }

  /** Claim the signer's ANTS share of funded `epochs` of `emissions`. */
  async claimAnts(signer: AbstractSigner, emissions: string, epochs: number[]): Promise<string> {
    return this._execWrite(signer, COLONY_POOL_ABI, 'claimAnts', emissions, epochs);
  }

  /** Pay a linked worker's own ANTS for `epochs` of `emissions` (outside what its link moved) to its payout wallet (anyone may call). */
  async claimAntsFor(signer: AbstractSigner, worker: string, emissions: string, epochs: number[]): Promise<string> {
    return this._execWrite(signer, COLONY_POOL_ABI, 'claimAntsFor', worker, emissions, epochs);
  }

  /** Claim the ANTS the pool owes the signer outright (see `antsOwed`). */
  async claimOwedAnts(signer: AbstractSigner): Promise<string> {
    return this._execWrite(signer, COLONY_POOL_ABI, 'claimOwedAnts');
  }

  /**
   * Give what an ended channel still holds to the pool's remainder recipient
   * (anyone may call), once the held claim window has passed
   * (`HeldStillClaimable` until then). For a channel that ended without the
   * pool's close, the first call starts that window. Reverts while the
   * channel is active.
   */
  async releaseHeld(signer: AbstractSigner, channelId: string): Promise<string> {
    return this._execWrite(signer, COLONY_POOL_ABI, 'releaseHeld', channelId);
  }

  /** `releaseHeld` for a channel of the AntseedChannels contract at `channelsAddress`, which the registry may have replaced. */
  async releaseHeldFrom(signer: AbstractSigner, channelsAddress: string, channelId: string): Promise<string> {
    return this._execWrite(signer, COLONY_POOL_ABI, 'releaseHeldFrom', channelsAddress, channelId);
  }

  /**
   * Pay the worker tail of the buyer-signed `auth` from what the channel
   * holds: while it is open, and for the held claim window after it ended.
   * `signer` must be one of the pool's operators (`NotPoolOperatorError`
   * otherwise). Reverts `NothingToClaim` when the tail pays nothing more.
   */
  async attributeHeldFrom(signer: AbstractSigner, channelsAddress: string, channelId: string, auth: PoolTailAuth): Promise<string> {
    try {
      return await this._execWrite(
        signer, COLONY_POOL_ABI, 'attributeHeldFrom',
        channelsAddress, channelId, auth.cumulativeAmount, auth.metadata, auth.signature,
      );
    } catch (err) {
      if (poolRevert(err)?.name === 'NotOperator') throw new NotPoolOperatorError(await signer.getAddress());
      throw err;
    }
  }

  /**
   * The worker `signer` signs an instruction to pay its earnings to `payout`,
   * valid until `deadline` (unix seconds). Signs only for a pool the chain's
   * factory created (`genuine.factory` on chain `genuine.evmChainId`), and
   * builds the digest itself, binding that chain, this pool and the worker's
   * current nonce. Nothing is sent.
   */
  async signPayoutAuthorization(
    signer: AbstractSigner, payout: string, deadline: number, genuine: { evmChainId: number; factory: string },
  ): Promise<WorkerPayoutAuthorization> {
    const chainId = await this._endpointChainId();
    if (chainId !== genuine.evmChainId) {
      throw new Error(`The RPC serves chain ${chainId}, not ${genuine.evmChainId}; nothing was signed`);
    }
    if (!await isColonyPool(this._provider, genuine.factory, this._contractAddress)) {
      throw new Error(`${this._contractAddress} is not an Antseed colony pool created by the factory ${genuine.factory}; nothing was signed`);
    }
    const worker = await signer.getAddress();
    const nonce = await this.read().getFunction('payoutNonce')(worker) as bigint;
    const digest = workerPayoutDigest(genuine.evmChainId, this._contractAddress, worker, payout, nonce, deadline);
    const signature = await signer.signMessage(getBytes(digest));
    return { chainId: genuine.evmChainId, pool: this._contractAddress, worker, payout, deadline, signature };
  }

  /**
   * The chain the RPC endpoint says it serves. A client configured with a chain id answers
   * `getNetwork()` from that configuration, so a single JSON-RPC endpoint is asked directly;
   * fallback endpoints are each checked against the configured chain before they serve a read.
   */
  private async _endpointChainId(): Promise<number> {
    const provider = this._provider as AbstractProvider & { send?: (method: string, params: unknown[]) => Promise<string> };
    return Number(provider.send ? BigInt(await provider.send('eth_chainId', [])) : (await provider.getNetwork()).chainId);
  }

  async setPayout(signer: AbstractSigner, authorization: WorkerPayoutAuthorization): Promise<string> {
    return this._execWrite(
      signer, COLONY_POOL_ABI, 'setPayout',
      authorization.worker, authorization.payout, authorization.deadline, authorization.signature,
    );
  }
}
