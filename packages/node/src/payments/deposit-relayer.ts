import { formatEther, verifyTypedData } from 'ethers';
import type { Identity } from '../p2p/identity.js';
import type { PeerId } from '../types/peer.js';
import type { SweepRequestPayload, SweepReceiptPayload, TransferRequestPayload } from '../types/protocol.js';
import type { SweepMux } from '../p2p/sweep-mux.js';
import { DepositRelayClient } from './evm/deposit-relay-client.js';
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
  /** The buyer wallet the sweep deposits for, or a relayed transfer pays. */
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
/** Don't bother submitting when the authorization expires too soon to land. */
const MIN_REMAINING_VALIDITY_SECS = 30;
/**
 * Longest a relayed transfer holds a relay slot waiting to mine. Its authorization expires within
 * minutes anyway, after which it can no longer land.
 */
const TRANSFER_RECEIPT_WAIT_MS = 120_000;

/**
 * Seller-side permissionless relayer for buyer deposit sweeps.
 *
 * On SweepRequest: verify the buyer's EIP-3009 signature locally, simulate
 * the call, check the fixed FEE clears gas cost by the configured minimum
 * profit, then submit sweepDeposit with the seller's funded wallet and report
 * progress via SweepReceipt. Losing a submission race to another relayer
 * (EIP-3009 nonce already used) is normal — logged and dropped.
 *
 * On TransferRequest (an x402 top-up of a buyer's wallet): simulate the
 * payer's signed USDC transfer, check its gas fits within one relay FEE (the
 * sweep that follows pays it), then submit it and report the same way.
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
      receiptWaitLimitMs: TRANSFER_RECEIPT_WAIT_MS,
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
    if (nowSecs <= payload.validAfter || nowSecs >= payload.validBefore - MIN_REMAINING_VALIDITY_SECS) {
      this._sendReceipt(mux, payload, 'rejected', undefined, 'authorization window invalid or expiring');
      return 'rejected';
    }

    let amount: bigint;
    try {
      amount = BigInt(payload.amount);
    } catch {
      this._sendReceipt(mux, payload, 'rejected', undefined, 'malformed amount');
      return 'rejected';
    }

    if (!this._verifySignature(payload, amount)) {
      this._sendReceipt(mux, payload, 'rejected', undefined, 'invalid signature');
      return 'rejected';
    }

    this._rememberNonce(nonceKey);

    const params = {
      from: payload.from,
      amount,
      validAfter: BigInt(payload.validAfter),
      validBefore: BigInt(payload.validBefore),
      nonce: payload.nonce,
      sig3009: payload.sig3009,
    };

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
        this._sendReceipt(mux, payload, 'rejected', undefined, 'simulation failed');
        return 'rejected';
      }

      const minProfit = this._config.minProfitBaseUnits ?? DEFAULT_MIN_PROFIT;
      if (estimate.profitUsdc < minProfit) {
        debugLog(`[Relayer] Unprofitable sweep for nonce ${payload.nonce.slice(0, 10)}...: fee=${estimate.fee} gasEst=${estimate.estGasCostUsdc} profit=${estimate.profitUsdc} min=${minProfit} gasPrice=${estimate.gasPriceWei} ethUsdE8=${estimate.ethPriceUsdE8}`);
        this._seenNonces.delete(nonceKey);
        this._sendReceipt(mux, payload, 'rejected', undefined, 'unprofitable for relayer');
        return 'rejected';
      }

      // The node refuses a send the wallet cannot cover at its max fee. Declining here, before
      // 'submitted', lets the buyer offer the sweep to the next relayer at once.
      if (estimate.balanceWei < estimate.upfrontGasCostWei) {
        this._seenNonces.delete(nonceKey);
        this._sendReceipt(mux, payload, 'rejected', undefined, 'insufficient gas balance');
        this._reportFailure(peerId, payload.from, 'insufficient-gas',
          `the relayer wallet holds ${formatEther(estimate.balanceWei)} ETH and sending the sweep needs ${formatEther(estimate.upfrontGasCostWei)} ETH`);
        return 'rejected';
      }

      this._sendReceipt(mux, payload, 'submitted');
      // Speed-ups of a stalled sweep stop where it would no longer pay for itself.
      const txHash = await this._client.sweep(this._identity.wallet, params, { maxFeePerGasWei: estimate.maxFeePerGasWei });
      debugLog(`[Relayer] Sweep confirmed for ${payload.from.slice(0, 10)}...: tx=${txHash} fee=${estimate.fee}`);
      this._sendReceipt(mux, payload, 'confirmed', txHash);
      return 'submitted';
    } catch (err) {
      // Losing the submission race (nonce consumed by another relayer) is normal.
      const detail = formatRpcErrorForLog(err);
      debugLog(`[Relayer] Sweep submission failed for nonce ${payload.nonce.slice(0, 10)}...: ${detail}`);
      this._sendReceipt(mux, payload, 'rejected', undefined, 'submission failed');
      this._reportFailure(peerId, payload.from, 'submission-failed', detail);
      return 'rejected';
    } finally {
      this._inFlight--;
    }
  }

  /**
   * Relay a payer's signed USDC transfer into a buyer's wallet. Never sends to a token or chain a
   * peer names: only this relayer's own USDC. USDC itself checks the signature (ECDSA or ERC-1271),
   * so the transfer is simulated instead of verified here.
   */
  async handleTransferRequest(
    peerId: PeerId,
    payload: TransferRequestPayload,
    mux: SweepMux,
  ): Promise<SweepHandleResult> {
    if (payload.evmChainId !== this._config.evmChainId ||
        payload.token.toLowerCase() !== this._config.usdcAddress.toLowerCase()) {
      debugLog(`[Relayer] Dropping transfer from ${peerId.slice(0, 12)}...: chain/token mismatch`);
      return 'dropped';
    }
    // Keyed by payer as well: EIP-3009 nonces are per authorizer.
    const nonceKey = `transfer:${payload.from.toLowerCase()}:${payload.nonce.toLowerCase()}`;
    if (this._seenNonces.has(nonceKey)) {
      debugLog(`[Relayer] Dropping transfer from ${peerId.slice(0, 12)}...: nonce already seen`);
      return 'dropped';
    }
    if (!this._admitPeerRequest(peerId)) {
      debugWarn(`[Relayer] Rate limit exceeded for ${peerId.slice(0, 12)}...`);
      return 'dropped';
    }
    if (this._inFlight >= (this._config.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT)) {
      debugLog(`[Relayer] Dropping transfer from ${peerId.slice(0, 12)}...: ${this._inFlight} relays already in flight`);
      return 'dropped';
    }
    const nowSecs = Math.floor(Date.now() / 1000);
    if (nowSecs <= payload.validAfter || nowSecs >= payload.validBefore - MIN_REMAINING_VALIDITY_SECS) {
      this._sendReceipt(mux, payload, 'rejected', undefined, 'authorization window invalid or expiring');
      return 'rejected';
    }
    const params: TransferAuthorizationParams = {
      from: payload.from,
      to: payload.to,
      value: BigInt(payload.value),
      validAfter: BigInt(payload.validAfter),
      validBefore: BigInt(payload.validBefore),
      nonce: payload.nonce,
      signature: payload.signature,
    };
    this._rememberNonce(nonceKey);
    const reject = (reason: string): SweepHandleResult => {
      this._seenNonces.delete(nonceKey);
      this._sendReceipt(mux, payload, 'rejected', undefined, reason);
      return 'rejected';
    };

    this._inFlight++;
    try {
      const minProfit = this._config.minProfitBaseUnits ?? DEFAULT_MIN_PROFIT;
      let estimate;
      try {
        // Fails when USDC would refuse it: a bad signature, a used nonce, too little USDC.
        const gas = await this._usdc.estimateTransfer(this._identity.wallet, params);
        estimate = await this._client.estimateGasAgainstFee(this._identity.wallet, gas, { minProfitUsdc: minProfit });
      } catch (err) {
        debugLog(`[Relayer] Transfer simulation failed for nonce ${payload.nonce.slice(0, 10)}...: ${formatRpcErrorForLog(err)}`);
        return reject('simulation failed');
      }
      if (estimate.profitUsdc < minProfit) {
        debugLog(`[Relayer] Transfer gas above one relay fee for nonce ${payload.nonce.slice(0, 10)}...: fee=${estimate.fee} gasEst=${estimate.estGasCostUsdc} min=${minProfit}`);
        return reject('unprofitable for relayer');
      }
      if (estimate.balanceWei < estimate.upfrontGasCostWei) {
        this._reportFailure(peerId, payload.to, 'insufficient-gas',
          `the relayer wallet holds ${formatEther(estimate.balanceWei)} ETH and sending the transfer needs ${formatEther(estimate.upfrontGasCostWei)} ETH`);
        return reject('insufficient gas balance');
      }

      this._sendReceipt(mux, payload, 'submitted');
      const txHash = await this._usdc.transfer(this._identity.wallet, params, { maxFeePerGasWei: estimate.maxFeePerGasWei });
      debugLog(`[Relayer] Transfer confirmed into ${payload.to.slice(0, 10)}...: tx=${txHash}`);
      this._sendReceipt(mux, payload, 'confirmed', txHash);
      return 'submitted';
    } catch (err) {
      const detail = formatRpcErrorForLog(err);
      debugLog(`[Relayer] Transfer submission failed for nonce ${payload.nonce.slice(0, 10)}...: ${detail}`);
      this._sendReceipt(mux, payload, 'rejected', undefined, 'submission failed');
      this._reportFailure(peerId, payload.to, 'submission-failed', detail);
      return 'rejected';
    } finally {
      this._inFlight--;
    }
  }

  private _reportFailure(peerId: PeerId, buyer: string, reason: SweepRelayFailure['reason'], detail: string): void {
    try {
      this._config.onFailure?.({ buyerPeerId: peerId, buyer, reason, detail });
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
    payload: { nonce: string },
    status: SweepReceiptPayload['status'],
    txHash?: string,
    reason?: string,
  ): void {
    try {
      mux.sendSweepReceipt({
        version: 1,
        authNonce: payload.nonce,
        status,
        ...(txHash ? { txHash } : {}),
        ...(reason ? { reason } : {}),
      });
    } catch (err) {
      debugLog(`[Relayer] Failed to send receipt: ${err instanceof Error ? err.message : err}`);
    }
  }
}
