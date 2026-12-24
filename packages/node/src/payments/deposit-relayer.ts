import { formatEther, verifyTypedData } from 'ethers';
import type { Identity } from '../p2p/identity.js';
import type { PeerId } from '../types/peer.js';
import type { SweepFundingPayload, SweepRequestPayload, SweepReceiptPayload } from '../types/protocol.js';
import type { SweepMux } from '../p2p/sweep-mux.js';
import { DepositRelayClient, type SweepParams, type SweepProfitEstimate } from './evm/deposit-relay-client.js';
import { UsdcAuthorizationClient, type TransferAuthorizationParams } from './evm/usdc-authorization-client.js';
import { RECEIVE_WITH_AUTHORIZATION_TYPES, makeUsdcDomain } from './evm/signatures.js';
import { debugLog, debugWarn } from '../utils/debug.js';
import { formatRpcErrorForLog } from './rpc-error-log.js';

export interface DepositRelayerConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  /** The relayer's own configured AntseedDepositRelay address. Requests
   *  pointing anywhere else are dropped — never submit to a peer-supplied
   *  contract address. */
  relayAddress: string;
  usdcAddress: string;
  evmChainId: number;
  /** Minimum acceptable profit (FEE - estimated gas cost) in USDC base units.
   *  May be negative to relay at a loss (e.g. local testing where anvil's gas
   *  price dwarfs the fee). Default: 0. */
  minProfitBaseUnits?: bigint;
  /** Max concurrent sweep submissions. Default: 2. */
  maxInFlight?: number;
  /** Max sweep requests accepted per peer per minute. Default: 6. */
  maxPerPeerPerMinute?: number;
  /** Chainlink ETH/USD aggregator the profit estimate reads (chain-config `ethUsdPriceFeedAddress`). */
  ethUsdPriceFeedAddress?: string;
  /** Called when the relayer could not relay a sweep it would have taken (see {@link SweepRelayFailure}). */
  onFailure?: (failure: SweepRelayFailure) => void;
}

/**
 * A sweep the relayer had to give up for a reason its operator can fix: the wallet holds too
 * little ETH to send it, or sending it failed. Declines that are part of normal operation (an
 * unprofitable or invalid request) are not reported.
 */
export interface SweepRelayFailure {
  buyerPeerId: PeerId;
  /** The buyer wallet the sweep deposits for. */
  buyer: string;
  reason: 'insufficient-gas' | 'submission-failed';
  /** What went wrong, for the operator's log. */
  detail: string;
}

export type SweepHandleResult = 'submitted' | 'rejected' | 'dropped';

const DEFAULT_MIN_PROFIT = 0n;
const DEFAULT_MAX_IN_FLIGHT = 2;
const DEFAULT_MAX_PER_PEER_PER_MINUTE = 6;
const SEEN_NONCES_MAX = 1024;
const RATE_WINDOW_MS = 60_000;
/**
 * A relayer refuses a sweep, or a funded sweep's transfer, whose authorization expires within this
 * many seconds: too soon to land. A buyer offering a funded sweep checks it first (`@antseed/cli`).
 */
export const MIN_REMAINING_VALIDITY_SECS = 30;

/**
 * Seller-side permissionless relayer for buyer deposit sweeps.
 *
 * On SweepRequest: verify the buyer's EIP-3009 signature locally, simulate
 * the call, check the fixed FEE clears gas cost by the configured minimum
 * profit, then submit sweepDeposit with the seller's funded wallet and report
 * progress via SweepReceipt. Losing a submission race to another relayer
 * (EIP-3009 nonce already used) is normal — logged and dropped.
 *
 * A request with `funding` (an x402 top-up) first submits the payer's transfer
 * into the buyer's wallet, then the sweep; see `_relayFunded`.
 */
export class DepositRelayer {
  private readonly _identity: Identity;
  private readonly _config: DepositRelayerConfig;
  private readonly _client: DepositRelayClient;
  private readonly _usdc: UsdcAuthorizationClient;
  private readonly _seenNonces = new Set<string>();
  private readonly _requestTimes = new Map<PeerId, number[]>();
  private _inFlight = 0;

  constructor(identity: Identity, config: DepositRelayerConfig) {
    this._identity = identity;
    this._config = config;
    this._client = new DepositRelayClient({
      rpcUrl: config.rpcUrl,
      ...(config.fallbackRpcUrls ? { fallbackRpcUrls: config.fallbackRpcUrls } : {}),
      contractAddress: config.relayAddress,
      evmChainId: config.evmChainId,
      ...(config.ethUsdPriceFeedAddress ? { ethUsdPriceFeedAddress: config.ethUsdPriceFeedAddress } : {}),
    });
    this._usdc = new UsdcAuthorizationClient({
      rpcUrl: config.rpcUrl,
      ...(config.fallbackRpcUrls ? { fallbackRpcUrls: config.fallbackRpcUrls } : {}),
      usdcAddress: config.usdcAddress,
      evmChainId: config.evmChainId,
    });
  }

  get client(): DepositRelayClient { return this._client; }
  get usdcClient(): UsdcAuthorizationClient { return this._usdc; }

  async handleSweepRequest(
    peerId: PeerId,
    payload: SweepRequestPayload,
    mux: SweepMux,
  ): Promise<SweepHandleResult> {
    // Never submit to a contract a peer told us about — only our own config.
    if (payload.evmChainId !== this._config.evmChainId ||
        payload.relayAddress.toLowerCase() !== this._config.relayAddress.toLowerCase()) {
      debugLog(`[Relayer] Dropping sweep from ${peerId.slice(0, 12)}...: chain/relay mismatch`);
      return 'dropped';
    }

    const nonceKey = payload.nonce.toLowerCase();
    if (this._seenNonces.has(nonceKey)) {
      debugLog(`[Relayer] Dropping sweep from ${peerId.slice(0, 12)}...: nonce already seen`);
      return 'dropped';
    }

    if (!this._admitPeerRequest(peerId)) {
      debugWarn(`[Relayer] Rate limit exceeded for ${peerId.slice(0, 12)}...`);
      return 'dropped';
    }

    const maxInFlight = this._config.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    if (this._inFlight >= maxInFlight) {
      debugLog(`[Relayer] Dropping sweep from ${peerId.slice(0, 12)}...: ${this._inFlight} sweeps already in flight`);
      return 'dropped';
    }

    const nowSecs = Math.floor(Date.now() / 1000);
    if (!windowOpenLongEnough(payload, nowSecs)) {
      this._sendReceipt(mux, payload, 'rejected', { reason: 'authorization window invalid or expiring' });
      return 'rejected';
    }

    let amount: bigint;
    try {
      amount = BigInt(payload.amount);
    } catch {
      this._sendReceipt(mux, payload, 'rejected', { reason: 'malformed amount' });
      return 'rejected';
    }

    if (!this._verifySignature(payload, amount)) {
      this._sendReceipt(mux, payload, 'rejected', { reason: 'invalid signature' });
      return 'rejected';
    }

    const funding = payload.funding ? fundingParams(payload, payload.funding, nowSecs) : null;
    if (funding && 'error' in funding) {
      this._sendReceipt(mux, payload, 'rejected', { reason: funding.error });
      return 'rejected';
    }

    this._rememberNonce(nonceKey);
    const params = sweepParams(payload, amount);
    if (funding) return this._relayFunded(peerId, payload, params, funding, mux);

    this._inFlight++;
    try {
      // Simulation failure (used nonce, bad sig, amount <= FEE, min-deposit,
      // credit limit) → reject.
      let estimate;
      try {
        estimate = await this._client.estimateSweepProfit(this._identity.wallet, params, {
          minProfitUsdc: this._config.minProfitBaseUnits ?? DEFAULT_MIN_PROFIT,
        });
      } catch (err) {
        debugLog(`[Relayer] Simulation failed for nonce ${payload.nonce.slice(0, 10)}...: ${formatRpcErrorForLog(err)}`);
        this._seenNonces.delete(nonceKey);
        this._sendReceipt(mux, payload, 'rejected', { reason: 'simulation failed' });
        return 'rejected';
      }

      const minProfit = this._config.minProfitBaseUnits ?? DEFAULT_MIN_PROFIT;
      if (estimate.profitUsdc < minProfit) {
        debugLog(`[Relayer] Unprofitable sweep for nonce ${payload.nonce.slice(0, 10)}...: fee=${estimate.fee} gasEst=${estimate.estGasCostUsdc} profit=${estimate.profitUsdc} min=${minProfit} gasPrice=${estimate.gasPriceWei} ethUsdE8=${estimate.ethPriceUsdE8}`);
        this._seenNonces.delete(nonceKey);
        this._sendReceipt(mux, payload, 'rejected', { reason: 'unprofitable for relayer' });
        return 'rejected';
      }

      // The node refuses a send the wallet cannot cover at its max fee. Declining here, before
      // 'submitted', lets the buyer offer the sweep to the next relayer at once.
      if (estimate.balanceWei < estimate.upfrontGasCostWei) {
        this._seenNonces.delete(nonceKey);
        this._sendReceipt(mux, payload, 'rejected', { reason: 'insufficient gas balance' });
        this._reportFailure(peerId, payload, 'insufficient-gas',
          `the relayer wallet holds ${formatEther(estimate.balanceWei)} ETH and sending the sweep needs ${formatEther(estimate.upfrontGasCostWei)} ETH`);
        return 'rejected';
      }

      this._sendReceipt(mux, payload, 'submitted');
      // Speed-ups of a stalled sweep stop where it would no longer pay for itself.
      const txHash = await this._client.sweep(this._identity.wallet, params, { maxFeePerGasWei: estimate.maxFeePerGasWei });
      debugLog(`[Relayer] Sweep confirmed for ${payload.from.slice(0, 10)}...: tx=${txHash} fee=${estimate.fee}`);
      this._sendReceipt(mux, payload, 'confirmed', { txHash });
      return 'submitted';
    } catch (err) {
      // Losing the submission race (nonce consumed by another relayer) is normal.
      const detail = formatRpcErrorForLog(err);
      debugLog(`[Relayer] Sweep submission failed for nonce ${payload.nonce.slice(0, 10)}...: ${detail}`);
      this._sendReceipt(mux, payload, 'rejected', { reason: 'submission failed' });
      this._reportFailure(peerId, payload, 'submission-failed', detail);
      return 'rejected';
    } finally {
      this._inFlight--;
    }
  }

  /**
   * A funded sweep: submit the payer's transfer into the buyer's wallet, report 'funded', then
   * sweep it. The sweep cannot be simulated before the funding lands, so the request is checked
   * up front instead: the transfer simulates, the relay's own deposit guards pass for the net
   * amount, and the one FEE covers both transactions. A sweep that fails after the funding
   * landed leaves the USDC in the buyer's wallet, where the buyer's own sweeps pick it up.
   */
  private async _relayFunded(
    peerId: PeerId,
    payload: SweepRequestPayload,
    params: SweepParams,
    funding: TransferAuthorizationParams,
    mux: SweepMux,
  ): Promise<SweepHandleResult> {
    const { amount } = params;
    const nonceKey = payload.nonce.toLowerCase();
    const reject = (reason: string): SweepHandleResult => {
      this._seenNonces.delete(nonceKey);
      this._sendReceipt(mux, payload, 'rejected', { reason: reason });
      return 'rejected';
    };
    this._inFlight++;
    let fundingTxHash: string | undefined;
    try {
      let estimate: SweepProfitEstimate;
      try {
        const fundingGas = await this._usdc.estimateTransfer(this._identity.wallet, funding);
        estimate = await this._client.estimateFundedSweepProfit(this._identity.wallet, fundingGas, {
          minProfitUsdc: this._config.minProfitBaseUnits ?? DEFAULT_MIN_PROFIT,
        });
      } catch (err) {
        debugLog(`[Relayer] Funding simulation failed for nonce ${payload.nonce.slice(0, 10)}...: ${formatRpcErrorForLog(err)}`);
        return reject('funding simulation failed');
      }
      if (estimate.fee >= amount) return reject('amount does not cover the fee');
      const guard = await this._client.sweepGuardFailure(payload.from, amount - estimate.fee).catch(() => 'unreadable' as const);
      if (guard) return reject(guard === 'unreadable' ? 'deposit guards unreadable' : guard);

      const minProfit = this._config.minProfitBaseUnits ?? DEFAULT_MIN_PROFIT;
      if (estimate.profitUsdc < minProfit) {
        debugLog(`[Relayer] Unprofitable funded sweep for nonce ${payload.nonce.slice(0, 10)}...: fee=${estimate.fee} gasEst=${estimate.estGasCostUsdc} min=${minProfit}`);
        return reject('unprofitable for relayer');
      }
      if (estimate.balanceWei < estimate.upfrontGasCostWei) {
        this._reportFailure(peerId, payload, 'insufficient-gas',
          `the relayer wallet holds ${formatEther(estimate.balanceWei)} ETH and a funded sweep needs ${formatEther(estimate.upfrontGasCostWei)} ETH`);
        return reject('insufficient gas balance');
      }

      this._sendReceipt(mux, payload, 'submitted');
      // Both transactions share the one FEE: the funding may spend up to the same cap per gas.
      fundingTxHash = await this._usdc.transfer(this._identity.wallet, funding, { maxFeePerGasWei: estimate.maxFeePerGasWei });
      this._sendReceipt(mux, payload, 'funded', { fundingTxHash });

      const txHash = await this._client.sweep(this._identity.wallet, params, { maxFeePerGasWei: estimate.maxFeePerGasWei });
      debugLog(`[Relayer] Funded sweep confirmed for ${payload.from.slice(0, 10)}...: funding=${fundingTxHash} tx=${txHash} fee=${estimate.fee}`);
      this._sendReceipt(mux, payload, 'confirmed', { txHash, fundingTxHash });
      return 'submitted';
    } catch (err) {
      const detail = formatRpcErrorForLog(err);
      debugLog(`[Relayer] Funded sweep failed for nonce ${payload.nonce.slice(0, 10)}...: ${detail}`);
      this._sendReceipt(mux, payload, 'rejected', { reason: fundingTxHash ? 'sweep failed after funding' : 'submission failed', fundingTxHash });
      this._reportFailure(peerId, payload, 'submission-failed', detail);
      return 'rejected';
    } finally {
      this._inFlight--;
    }
  }

  private _reportFailure(peerId: PeerId, payload: SweepRequestPayload, reason: SweepRelayFailure['reason'], detail: string): void {
    try {
      this._config.onFailure?.({ buyerPeerId: peerId, buyer: payload.from, reason, detail });
    } catch (err) {
      debugLog(`[Relayer] Failure listener threw: ${err instanceof Error ? err.message : err}`);
    }
  }

  private _rememberNonce(nonceKey: string): void {
    this._seenNonces.add(nonceKey);
    if (this._seenNonces.size > SEEN_NONCES_MAX) {
      const oldest = this._seenNonces.values().next().value;
      if (oldest !== undefined) this._seenNonces.delete(oldest);
    }
  }

  private _verifySignature(payload: SweepRequestPayload, amount: bigint): boolean {
    try {
      const usdcDomain = makeUsdcDomain(this._config.evmChainId, this._config.usdcAddress);
      const recovered = verifyTypedData(usdcDomain, RECEIVE_WITH_AUTHORIZATION_TYPES, {
        from: payload.from,
        to: this._config.relayAddress,
        value: amount,
        validAfter: BigInt(payload.validAfter),
        validBefore: BigInt(payload.validBefore),
        nonce: payload.nonce,
      }, payload.sig3009);
      return recovered.toLowerCase() === payload.from.toLowerCase();
    } catch {
      return false;
    }
  }

  private _admitPeerRequest(peerId: PeerId): boolean {
    const limit = this._config.maxPerPeerPerMinute ?? DEFAULT_MAX_PER_PEER_PER_MINUTE;
    const now = Date.now();
    const times = (this._requestTimes.get(peerId) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    if (times.length >= limit) {
      this._requestTimes.set(peerId, times);
      return false;
    }
    times.push(now);
    this._requestTimes.set(peerId, times);
    // Bound the map: drop stale peers opportunistically.
    if (this._requestTimes.size > 512) {
      for (const [key, value] of this._requestTimes) {
        if (value.every((t) => now - t >= RATE_WINDOW_MS)) this._requestTimes.delete(key);
      }
    }
    return true;
  }

  private _sendReceipt(
    mux: SweepMux,
    payload: SweepRequestPayload,
    status: SweepReceiptPayload['status'],
    { txHash, fundingTxHash, reason }: Partial<Pick<SweepReceiptPayload, 'txHash' | 'fundingTxHash' | 'reason'>> = {},
  ): void {
    try {
      mux.sendSweepReceipt({
        version: 1,
        authNonce: payload.nonce,
        status,
        ...(txHash ? { txHash } : {}),
        ...(fundingTxHash ? { fundingTxHash } : {}),
        ...(reason ? { reason } : {}),
      });
    } catch (err) {
      debugLog(`[Relayer] Failed to send receipt: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/** An EIP-3009 window that has opened and stays open long enough for a relayer to land it. */
function windowOpenLongEnough(window: { validAfter: number; validBefore: number }, nowSecs: number): boolean {
  return nowSecs > window.validAfter && nowSecs < window.validBefore - MIN_REMAINING_VALIDITY_SECS;
}

/** The relay's `sweepDeposit` arguments for a sweep of `amount`. */
function sweepParams(payload: SweepRequestPayload, amount: bigint): SweepParams {
  return {
    from: payload.from,
    amount,
    validAfter: BigInt(payload.validAfter),
    validBefore: BigInt(payload.validBefore),
    nonce: payload.nonce,
    sig3009: payload.sig3009,
  };
}

/**
 * A funded sweep's transfer as USDC takes it: into the sweep's buyer, of exactly the swept amount,
 * inside a window that leaves time to land both transactions. An `error` when it is not.
 */
function fundingParams(payload: SweepRequestPayload, funding: SweepFundingPayload, nowSecs: number): TransferAuthorizationParams | { error: string } {
  if (funding.value !== payload.amount) return { error: 'funding does not match the sweep amount' };
  if (!windowOpenLongEnough(funding, nowSecs)) return { error: 'funding window invalid or expiring' };
  return {
    from: funding.from,
    to: payload.from,
    value: BigInt(funding.value),
    validAfter: BigInt(funding.validAfter),
    validBefore: BigInt(funding.validBefore),
    nonce: funding.nonce,
    signature: funding.signature,
  };
}
