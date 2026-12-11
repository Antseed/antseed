import { Contract, Interface, TypedDataEncoder, getAddress, getBigInt, isError, keccak256, toUtf8Bytes } from 'ethers';
import type { AbstractProvider, AbstractSigner, TypedDataDomain } from 'ethers';
import { BaseEvmClient, bufferedGasLimit } from './base-evm-client.js';
import { debugLog } from '../../utils/debug.js';
import { formatRpcErrorForLog } from '../rpc-error-log.js';

export interface DepositRelayClientConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  contractAddress: string;
  evmChainId?: number;
  /** Chainlink ETH/USD aggregator the profit estimate reads (chain-config `ethUsdPriceFeedAddress`). */
  ethUsdPriceFeedAddress?: string;
  /** Optional USDC token address used as `from` for EIP-1271 signer compatibility probes. */
  usdcAddress?: string;
}

export interface SweepParams {
  from: string;
  amount: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: string; // bytes32 hex
  sig3009: string;
}

export interface SweepProfitEstimate {
  gasEstimate: bigint;
  /** Expected price per gas: the latest base fee plus 25%, plus the tip the sweep would send. */
  gasPriceWei: bigint;
  /** ETH/USD the cost was converted at, with 8 decimals. */
  ethPriceUsdE8: bigint;
  /** Estimated gas cost converted to USDC base units (6 decimals). */
  estGasCostUsdc: bigint;
  /** The contract's fixed FEE the relayer earns. */
  fee: bigint;
  /** fee - estGasCostUsdc; negative when relaying costs more than it pays. */
  profitUsdc: bigint;
  /** Highest max fee per gas at which the sweep still earns `minProfitUsdc` (the estimate's option). */
  maxFeePerGasWei: bigint;
  /**
   * ETH the relayer must hold for the node to accept the sweep: the buffered gas limit at the max
   * fee per gas it is sent with. A wallet holding less is refused with "insufficient funds".
   */
  upfrontGasCostWei: bigint;
  /** The relayer wallet's ETH balance when the sweep was priced. */
  balanceWei: bigint;
}

export interface SweepEventConfirmation {
  txHash: string;
  blockNumber: number;
  buyer: string;
  relayer: string;
  deposited: bigint;
  fee: bigint;
  authNonce: string;
}

/**
 * Result of checking whether a buyer address can produce signatures accepted by
 * Base USDC's EIP-3009 `receiveWithAuthorization` (which routes addresses with
 * non-empty bytecode — including EIP-7702 delegations — through EIP-1271
 * `isValidSignature` instead of `ecrecover`).
 */
export interface Eip3009SignerSupportResult {
  supported: boolean;
  hasCode: boolean;
  delegatedTo?: string;
  indeterminate?: boolean;
}

export interface CheckEip3009SignerSupportOptions {
  /**
   * Caller (`from`) address for the EIP-1271 `eth_call`. Pass the USDC token
   * address so caller-allowlisting delegates see the same caller as on-chain
   * `receiveWithAuthorization`.
   */
  from?: string;
}

/**
 * Non-spendable 32-byte digest used for read-only EIP-1271 `isValidSignature`
 * probes before funding or sweeping. Its 24-byte preimage cannot collide with
 * an EVM transaction, EIP-191 personal message, or EIP-712 typed-data digest.
 */
export const EIP1271_PROBE_DIGEST = keccak256(toUtf8Bytes('antseed:eip1271-probe:v1'));

const EIP7702_DESIGNATOR_RE = /^0xef0100([0-9a-f]{40})$/i;
const EIP1271_MAGIC_VALUE = '0x1626ba7e';
const EIP1271_MAGIC_WORD = `${EIP1271_MAGIC_VALUE}${'0'.repeat(56)}`;
const HEX_BYTES_RE = /^0x(?:[0-9a-f]{2})+$/i;
const EVM_REVERT_MESSAGE_RE = /\bexecution reverted\b|\breverted with\b|\binvalid opcode\b|\binvalid jump\b|\bstack (?:under|over)flow\b|\bvm execution error\b/i;
const EIP1271_INTERFACE = new Interface([
  'function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)',
]);

/**
 * Extract the target address from an EIP-7702 delegation designator
 * (`0xef0100` + 20-byte address, 48 hex chars). Returns `undefined` for empty
 * code (`0x`) or any non-7702 contract bytecode.
 */
export function parseEip7702Delegate(code: string): string | undefined {
  const match = EIP7702_DESIGNATOR_RE.exec(code);
  if (!match) return undefined;
  return getAddress(`0x${match[1]!.toLowerCase()}`);
}

function hasJsonRpcRevertCode(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const record = obj as Record<string, unknown>;
  if (record.code === 3) return true;
  if (record.error && hasJsonRpcRevertCode(record.error)) return true;
  if (record.info && hasJsonRpcRevertCode(record.info)) return true;
  return false;
}

function extractNestedRpcErrorMessage(obj: unknown): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const record = obj as { error?: unknown; info?: unknown };
  if (record.info && typeof record.info === 'object') {
    const infoErr = (record.info as { error?: unknown }).error;
    if (infoErr && typeof infoErr === 'object' && typeof (infoErr as { message?: unknown }).message === 'string') {
      return (infoErr as { message: string }).message;
    }
  }
  if (record.error && typeof record.error === 'object' && typeof (record.error as { message?: unknown }).message === 'string') {
    return (record.error as { message: string }).message;
  }
  return undefined;
}

function matchesEvmRevertMessage(text: string): boolean {
  // ethers uses "missing revert data" for CALL_EXCEPTIONs built from non-revert JSON-RPC errors.
  if (/missing revert data/i.test(text)) return false;
  return EVM_REVERT_MESSAGE_RE.test(text);
}

function isEvmCallRevert(err: unknown): boolean {
  if (
    isError(err, 'TIMEOUT')
    || isError(err, 'NETWORK_ERROR')
    || isError(err, 'SERVER_ERROR')
    || isError(err, 'CANCELLED')
  ) {
    return false;
  }
  if (hasJsonRpcRevertCode(err)) return true;

  // ethers 6 wraps EVERY eth_call JSON-RPC error (including -32000 header not found,
  // -32603 Internal error, -32002 request timed out) as CALL_EXCEPTION. Only treat it
  // as an on-chain revert when the node returned revert data, a decoded reason, or an
  // explicit EVM revert/exception RPC error message.
  if (isError(err, 'CALL_EXCEPTION')) {
    if (typeof err.data === 'string' && err.data !== '0x' && HEX_BYTES_RE.test(err.data)) {
      return true;
    }
    if (typeof err.reason === 'string' && err.reason.length > 0) {
      return true;
    }
    const rpcMessage = extractNestedRpcErrorMessage(err);
    if (rpcMessage !== undefined) {
      return matchesEvmRevertMessage(rpcMessage);
    }
    const shortMessage = typeof err.shortMessage === 'string' ? err.shortMessage : '';
    return matchesEvmRevertMessage(shortMessage);
  }

  const rpcMessage = extractNestedRpcErrorMessage(err);
  if (rpcMessage !== undefined) {
    return matchesEvmRevertMessage(rpcMessage);
  }
  const message = err instanceof Error ? err.message : String(err);
  return matchesEvmRevertMessage(message);
}

/**
 * Probe whether `signerAddress` accepts a raw 65-byte ECDSA `signature` over
 * `digest` in USDC's EIP-3009 `receiveWithAuthorization`.
 *
 * - Pure EOAs (`getCode === '0x'`) always pass without extra RPC calls.
 * - Addresses with code (such as EIP-7702 delegated EOAs) are checked via an
 *   on-chain EIP-1271 `isValidSignature(bytes32,bytes)` `eth_call` (passing
 *   `opts.from` — typically the USDC token address — to mirror USDC's caller).
 *   Matching Circle's `SignatureChecker`, any return of at least 32 bytes whose
 *   first 32-byte word is `0x1626ba7e` right-padded with zeros passes; other
 *   return values or genuine EVM reverts fail closed (`supported: false`).
 * - Transient RPC/network/JSON-RPC errors fail open with `indeterminate: true`.
 * - Known limitation: `eth_call` runs with `gasPrice = 0` (setting a non-zero
 *   gas price against a zero-ETH token contract requires state overrides that
 *   not all public RPCs support). Smart-account delegates that intentionally
 *   accept raw hashes only off-chain when `tx.gasprice == 0` can therefore read
 *   as `supported: true` here and still be rejected by relayer simulation.
 */
export async function checkEip3009SignerSupport(
  provider: AbstractProvider,
  signerAddress: string,
  digest: string,
  signature: string,
  opts?: CheckEip3009SignerSupportOptions,
): Promise<Eip3009SignerSupportResult> {
  let code: string;
  try {
    code = await provider.getCode(signerAddress);
  } catch {
    return { supported: true, hasCode: false, indeterminate: true };
  }
  if (!code || code === '0x') {
    return { supported: true, hasCode: false };
  }

  const delegatedTo = parseEip7702Delegate(code);
  const base: Pick<Eip3009SignerSupportResult, 'hasCode' | 'delegatedTo'> = delegatedTo
    ? { hasCode: true, delegatedTo }
    : { hasCode: true };

  const data = EIP1271_INTERFACE.encodeFunctionData('isValidSignature', [digest, signature]);
  let raw: string;
  try {
    raw = await provider.call({
      ...(opts?.from ? { from: opts.from } : {}),
      to: signerAddress,
      data,
    });
  } catch (err) {
    if (isEvmCallRevert(err)) {
      return { supported: false, ...base };
    }
    return { supported: true, ...base, indeterminate: true };
  }

  if (
    typeof raw === 'string'
    && raw.length >= 66
    && HEX_BYTES_RE.test(raw)
    && raw.slice(0, 66).toLowerCase() === EIP1271_MAGIC_WORD
  ) {
    return { supported: true, ...base };
  }
  return { supported: false, ...base };
}

const USD_E8 = 10n ** 8n;
/**
 * ETH/USD when neither the caller nor a fresh Chainlink reading gives one: the fixed price the
 * estimate used before it read the feed. It sits well above where ETH trades, so without a price
 * the check is stricter (a sweep refused that would have paid), never a sweep accepted at a loss.
 */
const FALLBACK_ETH_PRICE_USD_E8 = 10_000n * USD_E8;
/** A Chainlink answer older than this, against the latest block's timestamp, is not used. */
const ETH_PRICE_FEED_MAX_AGE_SECS = 2n * 60n * 60n;
/** Headroom over the latest base fee for it rising while the sweep waits. */
const BASE_FEE_MARGIN_NUM = 5n;
const BASE_FEE_MARGIN_DEN = 4n;
/** wei x USD/ETH (8 decimals) → USDC base units (6 decimals): / 1e18 / 1e8 * 1e6. */
const WEI_USD_E8_TO_USDC = 10n ** 20n;

/** Chainlink aggregator; ETH/USD answers with 8 decimals. */
const CHAINLINK_AGGREGATOR_ABI = [
  'function latestRoundData() external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
] as const;

const DEPOSIT_RELAY_ABI = [
  'function sweepDeposit(address from, uint256 amount, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes sig3009) external',
  'function FEE() external view returns (uint256)',
  'function usdc() external view returns (address)',
  'function deposits() external view returns (address)',
  'event SweepExecuted(address indexed buyer, address indexed relayer, uint256 deposited, uint256 fee, bytes32 authNonce)',
] as const;

const DEPOSIT_RELAY_INTERFACE = new Interface(DEPOSIT_RELAY_ABI);

export class DepositRelayClient extends BaseEvmClient {
  private readonly _ethUsdPriceFeedAddress: string | null;
  private readonly _usdcAddress: string | null;

  constructor(config: DepositRelayClientConfig) {
    super(config.rpcUrl, config.contractAddress, config.fallbackRpcUrls, config.evmChainId);
    this._ethUsdPriceFeedAddress = config.ethUsdPriceFeedAddress ?? null;
    this._usdcAddress = config.usdcAddress ?? null;
  }

  // ─── Relayer Operations ────────────────────────────────────────────

  /** `opts.maxFeePerGasWei` caps what speeding up a stalled sweep may pay (see `estimateSweepProfit`). */
  async sweep(signer: AbstractSigner, params: SweepParams, opts?: { maxFeePerGasWei?: bigint }): Promise<string> {
    return this._execWriteWithin(
      signer,
      opts?.maxFeePerGasWei ?? null,
      DEPOSIT_RELAY_ABI,
      'sweepDeposit',
      params.from,
      params.amount,
      params.validAfter,
      params.validBefore,
      params.nonce,
      params.sig3009,
    );
  }

  /**
   * Simulate the sweep and estimate the relayer's profit against the fixed
   * FEE. Throws if the simulation reverts (bad signature, used nonce, expired
   * window, min-deposit violation, ...) — callers should treat a throw as
   * "do not relay".
   *
   * The cost is what the sweep is expected to pay: the latest base fee plus 25% and the tip the
   * sweep would send, at `opts.ethPriceUsd`, else the Chainlink ETH/USD feed, else a cautious
   * constant. `maxFeePerGasWei` is the gas price at which the fee no longer covers the gas.
   * Base's L1 data fee is not counted. It is usually a small fraction of a cent for a sweep, but a
   * sweep within that much of break-even can lose it at `minProfitUsdc` 0.
   */
  async estimateSweepProfit(
    signer: AbstractSigner,
    params: SweepParams,
    opts?: { ethPriceUsd?: bigint; minProfitUsdc?: bigint },
  ): Promise<SweepProfitEstimate> {
    const connected = this._ensureConnected(signer);
    const contract = new Contract(this._contractAddress, DEPOSIT_RELAY_ABI, connected);
    const populated = await contract.getFunction('sweepDeposit').populateTransaction(
      params.from,
      params.amount,
      params.validAfter,
      params.validBefore,
      params.nonce,
      params.sig3009,
    );
    const signerAddress = await connected.getAddress();
    const [gasEstimate, block, feeFields, fee, balanceWei] = await Promise.all([
      connected.estimateGas(populated),
      this._provider.getBlock('latest'),
      // The tip the sweep itself would send (see BaseEvmClient._feeFields).
      this._feeFields(),
      this.fee(),
      this._provider.getBalance(signerAddress),
    ]);

    const baseFee = block?.baseFeePerGas;
    if (!block || baseFee == null) throw new Error('cannot read the base fee to price the sweep');
    const tipWei = getBigInt(feeFields.maxPriorityFeePerGas ?? 0);
    const gasPriceWei = (baseFee * BASE_FEE_MARGIN_NUM) / BASE_FEE_MARGIN_DEN + tipWei;
    // What the node reserves from the wallet when the sweep is sent (see BaseEvmClient._sendBuffered).
    const sendMaxFeePerGas = feeFields.maxFeePerGas != null ? getBigInt(feeFields.maxFeePerGas) : baseFee * 2n + tipWei;
    const upfrontGasCostWei = bufferedGasLimit(gasEstimate) * sendMaxFeePerGas;
    const ethPriceUsdE8 = await this._ethPriceUsdE8(opts?.ethPriceUsd, block.timestamp);
    const estGasCostUsdc = (gasEstimate * gasPriceWei * ethPriceUsdE8) / WEI_USD_E8_TO_USDC;

    const budgetUsdc = fee - (opts?.minProfitUsdc ?? 0n);
    const maxFeePerGasWei = budgetUsdc > 0n && gasEstimate > 0n
      ? (budgetUsdc * WEI_USD_E8_TO_USDC) / (gasEstimate * ethPriceUsdE8)
      : 0n;

    return {
      gasEstimate,
      gasPriceWei,
      ethPriceUsdE8,
      estGasCostUsdc,
      fee,
      profitUsdc: fee - estGasCostUsdc,
      maxFeePerGasWei,
      upfrontGasCostWei,
      balanceWei,
    };
  }

  /** ETH/USD with 8 decimals: the override, else a fresh positive Chainlink answer, else the fallback. */
  private async _ethPriceUsdE8(overrideUsd: bigint | undefined, blockTimestamp: number): Promise<bigint> {
    if (overrideUsd !== undefined && overrideUsd > 0n) return overrideUsd * USD_E8;
    if (this._ethUsdPriceFeedAddress) {
      try {
        const feed = new Contract(this._ethUsdPriceFeedAddress, CHAINLINK_AGGREGATOR_ABI, this._provider);
        const round = await feed.getFunction('latestRoundData')();
        const answer = getBigInt(round.answer);
        const age = BigInt(blockTimestamp) - getBigInt(round.updatedAt);
        if (answer > 0n && age <= ETH_PRICE_FEED_MAX_AGE_SECS) return answer;
        debugLog(`[Relayer] ETH/USD feed unusable (answer=${answer}, age=${age}s); using the fallback price`);
      } catch (err) {
        debugLog(`[Relayer] ETH/USD feed read failed: ${formatRpcErrorForLog(err)}; using the fallback price`);
      }
    }
    return FALLBACK_ETH_PRICE_USD_E8;
  }

  // ─── View Functions ─────────────────────────────────────────────────

  /** The contract's fixed, immutable relayer fee in USDC base units. */
  async fee(): Promise<bigint> {
    const contract = new Contract(this._contractAddress, DEPOSIT_RELAY_ABI, this._provider);
    return contract.getFunction('FEE')() as Promise<bigint>;
  }

  /**
   * Confirm a relayer-reported transaction by reading its receipt and matching
   * the relay's SweepExecuted event against the buyer authorization nonce.
   */
  async getSweepConfirmation(
    txHash: string,
    expected?: {
      buyer?: string;
      deposited?: bigint;
      fee?: bigint;
      authNonce?: string;
    },
  ): Promise<SweepEventConfirmation | null> {
    const receipt = await this._provider.getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) return null;

    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== this._contractAddress.toLowerCase()) continue;
      const parsed = (() => {
        try {
          return DEPOSIT_RELAY_INTERFACE.parseLog(log);
        } catch {
          return null;
        }
      })();
      if (!parsed || parsed.name !== 'SweepExecuted') continue;
      const args = parsed.args as unknown as {
        buyer: string;
        relayer: string;
        deposited: bigint;
        fee: bigint;
        authNonce: string;
      };
      if (expected?.buyer && args.buyer.toLowerCase() !== expected.buyer.toLowerCase()) continue;
      if (expected?.deposited !== undefined && args.deposited !== expected.deposited) continue;
      if (expected?.fee !== undefined && args.fee !== expected.fee) continue;
      if (expected?.authNonce && args.authNonce.toLowerCase() !== expected.authNonce.toLowerCase()) continue;
      return {
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        buyer: args.buyer,
        relayer: args.relayer,
        deposited: args.deposited,
        fee: args.fee,
        authNonce: args.authNonce,
      };
    }

    return null;
  }

  /**
   * Check whether USDC has consumed the EIP-3009 authorization nonce. Because
   * sweep authorizations are signed with `to = AntseedDepositRelay`, and the
   * relay call is atomic, a consumed nonce is a strong fallback confirmation
   * that the sweep transaction landed even when no relayer tx hash was reported.
   */
  async isAuthorizationUsed(usdcAddress: string, from: string, nonce: string): Promise<boolean> {
    const usdc = new Contract(
      usdcAddress,
      ['function authorizationState(address authorizer, bytes32 nonce) external view returns (bool)'],
      this._provider,
    );
    return usdc.getFunction('authorizationState')(from, nonce) as Promise<boolean>;
  }

  /**
   * Compare a locally computed EIP-712 domain against the deployed USDC
   * token's DOMAIN_SEPARATOR(). Circle's domain params (name/version) vary by
   * deployment — call this before signing EIP-3009 authorizations so a
   * mismatch fails loudly instead of producing signatures the token rejects.
   */
  async verifyUsdcDomain(usdcAddress: string, domain: TypedDataDomain): Promise<boolean> {
    const usdc = new Contract(
      usdcAddress,
      ['function DOMAIN_SEPARATOR() external view returns (bytes32)'],
      this._provider,
    );
    const onChain = await usdc.getFunction('DOMAIN_SEPARATOR')() as string;
    return onChain.toLowerCase() === TypedDataEncoder.hashDomain(domain).toLowerCase();
  }

  /**
   * Check whether `signerAddress` supports raw ECDSA signatures under USDC's
   * EIP-3009 `receiveWithAuthorization` (handles EIP-7702 / EIP-1271 accounts).
   */
  async checkSignerSupport(
    signerAddress: string,
    digest: string,
    signature: string,
    opts?: CheckEip3009SignerSupportOptions,
  ): Promise<Eip3009SignerSupportResult> {
    const from = opts?.from ?? this._usdcAddress ?? undefined;
    return checkEip3009SignerSupport(
      this._provider,
      signerAddress,
      digest,
      signature,
      from !== undefined ? { from } : undefined,
    );
  }
}
