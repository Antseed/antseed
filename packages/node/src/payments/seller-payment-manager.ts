import { AbiCoder, type AbstractSigner, keccak256, verifyTypedData } from 'ethers';
import type { Identity } from '../p2p/identity.js';
import type { PaymentMux } from '../p2p/payment-mux.js';
import type {
  SpendingAuthPayload,
  OneOffChannelPlan,
  PaymentRequiredPayload,
  CloseChannelRequestPayload,
  CloseChannelResultPayload,
  CloseChannelRejectCode,
} from '../types/protocol.js';
import { DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS, VIDEO_JOB_HOLD_CODES } from '../types/protocol.js';
import { withTimeout } from '../utils/with-timeout.js';
import { ChannelsClient, type ChannelInfo } from './evm/channels-client.js';
import { isDeployedChannelsContract } from './chain-config.js';
import {
  SPENDING_AUTH_TYPES,
  RESERVE_AUTH_TYPES,
  makeChannelsDomain,
  encodeMetadata,
  ZERO_METADATA,
  zeroMetadataForHash,
  ZERO_METADATA_HASHES,
} from './evm/signatures.js';
import { debugLog, debugWarn } from '../utils/debug.js';
import { formatRpcErrorForLog } from './rpc-error-log.js';
import { peerIdToAddress } from '../types/peer.js';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type EndedChannelNotice, type StoredChannel } from './channel-store.js';
import { EndedChannelDispatcher } from './ended-channel-dispatcher.js';
import { classifyOnChainChannel, matchesChannelParties, type OnChainChannelState } from './channel-session-state.js';
import { decodeWorkerTail, workerTailProblem } from '@antseed/protocol/worker-attribution';
import type { WorkerPayment } from '../colony-pool/worker-payment.js';
import { isContractSignature, recoverContractSigner } from './contract-signature.js';

export interface SellerPaymentConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  channelsContractAddress: string;
  chainId: number;
  dataDir: string;
  /** Minimum USDC per request (base units). Default: "10000" ($0.01). */
  minBudgetPerRequest?: string;
  /**
   * First reserve suggested to a buyer with no channel here (base units).
   * Default: "1000000" ($1.00), the contract's default first-sign cap. A seller of
   * small per-request services may suggest less, so a buyer's deposit reaches
   * more sellers. Kept between `minBudgetPerRequest` and the cap.
   */
  suggestedReserveAmount?: string;
  /** Whether to settle as soon as the buyer disconnects and no request is still being served. Default: true. */
  settleOnDisconnect?: boolean;
  /**
   * Minimum unsettled delta (base units) required before idle settle will
   * submit a tx. Skips tiny settles whose gas cost exceeds the amount being
   * claimed. Only applied in `settleOnly` mode — final close() always settles
   * the full amount so no dust is left behind. Default: "2000" (~$0.002).
   */
  minSettleDelta?: string;
  /** Serve channels whose buyer already requested close on-chain, risking uncollectible work. Default: false. */
  serveWhileClosePending?: boolean;
  /** Idle time before a channel's latest signed amount is settled (channel stays open). Default: 10 min. */
  settlementIdleMs?: number;
  /** Idle time before a channel is closed. Default: 12 hours. */
  closeIdleMs?: number;
  /**
   * Called when this seller stops tracking a channel: it closed it, the buyer
   * withdrew it, or it was found ended or gone on-chain. `channelsAddress` is
   * the AntseedChannels contract the channel was reserved on, which the
   * registry may have replaced since; `latestAuth` the buyer's latest auth
   * this seller kept for it, when that carries a colony-pool worker tail. A
   * call that throws or rejects is made again on later timeout checks, also
   * after a restart, until one succeeds, so it must be safe to repeat. One
   * that returns a time (ms since the epoch) is made again then, also after a
   * restart, without counting as a failure. `pool` is what `endedChannelPool`
   * said when the channel ended, stored with the notice.
   */
  onChannelEnded?: (
    channelId: string,
    channelsAddress: string,
    latestAuth: EndedChannelAuth | null,
    pool: string | null,
  ) => void | number | Promise<void | number>;
  /**
   * The colony pool contract that holds what `channel` settled, or null when
   * none does, asked as the channel ends. Kept with its ended-channel notice,
   * so `onChannelEnded` still gets it after a restart with another
   * configuration.
   */
  endedChannelPool?: (channel: StoredChannel) => string | null;
  /** Called when a buyer's opening reserve() fails on-chain, so a host can say so outside debug logs. */
  onReserveFailed?: (failure: ReserveFailure) => void;
  /**
   * Reads a buyer's available (unlocked) AntseedDeposits balance. A video's
   * one-off channel tops up only after its create is accepted, so this read
   * checks before the create that the rest of the price can still be locked.
   * Without it the check is skipped: a topUp that then fails closes the
   * channel at the serious fee from the opening reserve.
   */
  readBuyerAvailableDeposit?: (buyerEvmAddr: string) => Promise<bigint>;
}

/** A buyer-signed SpendingAuth carrying a colony-pool worker tail (see `onChannelEnded`). */
export interface EndedChannelAuth {
  cumulativeAmount: bigint;
  metadata: string;
  signature: string;
}

/**
 * The latest auth `channel` stored, when it carries a worker tail the seller's
 * admission takes (workerTailProblem): within its amount, naming only
 * `workers`, the ones recorded serving the channel. null otherwise. A pool
 * operator can pay such a tail from what the channel holds (`attributeHeld`)
 * whatever its amount, even below what settled, so only an admitted one may
 * reach it. Every auth an ordinary channel keeps passed that check on its way
 * in; a one-off channel's never did (no worker serves one), so it is checked
 * here again.
 */
function storedWorkerTailAuth(channel: StoredChannel | null | undefined, workers: readonly string[]): EndedChannelAuth | null {
  const signature = settleableStoredSig(channel);
  const metadata = channel?.latestMetadata;
  if (!channel || !signature || !metadata || !channel.authMax) return null;
  const cumulativeAmount = BigInt(channel.authMax);
  try {
    if (decodeWorkerTail(metadata) === null) return null;
    if (workerTailProblem(metadata, cumulativeAmount, null, new Set(workers)) !== null) return null;
  } catch {
    return null;
  }
  return { cumulativeAmount, metadata, signature };
}

/**
 * The SpendingAuth signature `channel` stored, when the Channels contract can
 * settle with it. A seller once stored signatures it only checked with ethers,
 * which also takes a `v` of 0 or 1: such a one settles nothing, so the amount
 * it signs is not counted as accepted.
 */
function settleableStoredSig(channel: StoredChannel | null | undefined): string | null {
  const signature = channel?.latestSpendingAuthSig;
  return signature && isContractSignature(signature) ? signature : null;
}

/** A buyer's opening reserve() that failed: the buyer was not served on this channel. */
export interface ReserveFailure {
  buyerPeerId: string;
  channelId: string;
  error: string;
}

/** Default idle timeouts, shared by the stored-channel check here and the session tracker's timers. */
export const DEFAULT_SETTLEMENT_IDLE_MS = 600_000;
export const DEFAULT_CLOSE_IDLE_MS = 43_200_000;

/** Default minimum budget per request: $0.50 USDC (base units). */
const DEFAULT_MIN_BUDGET_PER_REQUEST = '500000';
/** How long a channel close waits for requests already being served before it goes ahead. */
const IDLE_CLOSE_DRAIN_MS = 15 * 60_000;
const IDLE_CLOSE_POLL_MS = 250;

/** ~200× typical Base settle gas cost at 0.006 gwei. */
export const DEFAULT_MIN_SETTLE_DELTA_STR = '2000';
const DEFAULT_MIN_SETTLE_DELTA = BigInt(DEFAULT_MIN_SETTLE_DELTA_STR);

/**
 * How long a buyer-requested close waits for an in-flight SpendingAuth to land
 * before declaring the channel still mid-accumulation. Mirrors the request
 * path's catch-up wait: the buyer's auth for the last response may still be on
 * the wire when the close request arrives.
 */
export const CLOSE_CATCH_UP_WAIT_MS = 5_000;
/** How long an auth only a mining top-up covers waits for it (outside the buyer lock). */
const OVER_CEILING_AUTH_WAIT_MS = 30_000;
/** How long an auth or request above the ceiling waits for a covering pending top-up to start. */
const PENDING_TOP_UP_START_MS = 2_000;
const PENDING_TOP_UP_POLL_MS = 50;
/** How long a buyer has, from the first ask, to send again what a restart lost. */
const RESTART_CATCH_UP_WINDOW_MS = 60_000;
/** How far a buyer's signed token counts may run past what the seller metered (see _signedTokensWithinMetered). */
const SIGNED_TOKEN_TOLERANCE = 2n;
/**
 * How long an auth whose counts run ahead of metering waits for requests
 * still being billed: a buyer signs an answer as soon as it arrives, often
 * before the seller has recorded its usage.
 */
const SIGNED_TOKENS_WAIT_MS = 5_000;
/**
 * Signed counts this many times what was metered, and at least
 * FLAG_TOKEN_FLOOR over it, are no estimate difference: the buyer is flagged.
 */
const FLAG_TOKEN_FACTOR = 100n;
const FLAG_TOKEN_FLOOR = 1_000_000n;

interface MeteredTokens {
  input: bigint;
  output: bigint;
  /**
   * Set on a channel restored from disk: the counts are only the usage served
   * since the restart, and signed counts are not checked until an auth is
   * accepted (see _persistLatestAuth).
   */
  sinceRestart?: true;
}

/**
 * The cumulative token counts a SpendingAuth's metadata carries, read from
 * the first four words (version, input, output, requests) as the stats
 * contract reads every layout; null when they cannot be read.
 */
function signedTokens(metadata: string): MeteredTokens | null {
  try {
    const [, input, output] = AbiCoder.defaultAbiCoder().decode(
      ['uint256', 'uint256', 'uint256', 'uint256'], metadata,
    ) as unknown as [bigint, bigint, bigint, bigint];
    return { input, output };
  } catch {
    return null;
  }
}

/** Whether metadata signs text tokens, which a one-off (video) channel never serves. */
function signsTextTokens(metadata: string): boolean {
  const signed = signedTokens(metadata);
  return signed !== null && (signed.input > 0n || signed.output > 0n);
}
/** Minimum gap between on-chain reads of one channel's deposit. */
const RESERVE_REFRESH_MIN_INTERVAL_MS = 10_000;
/** `retryAfterMs` hint returned with 'busy' / 'pending_auth' rejections. */
const CLOSE_RETRY_AFTER_MS = 2_000;

const TOP_UP_THRESHOLD_NOT_MET_SELECTOR = '0x1ea4506b';
const INSUFFICIENT_BALANCE_SELECTOR = '0xf4d678b8';
const IN_FLIGHT_TX_LIMIT_PHRASE = 'in-flight transaction limit';
/** Backoff stays well inside the buyer's 30-second AuthAck timeout. */
const RESERVE_BACKPRESSURE_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000] as const;
/**
 * Retries for a write that follows a reserve and reverts ChannelNotActive:
 * the RPC node serving it has not seen the reserve's block yet.
 */
const CHANNEL_VISIBILITY_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000] as const;
/** `ChannelNotActive()` selector, matched when ethers could not decode the revert. */
const CHANNEL_NOT_ACTIVE_SELECTOR = '0xac853123';
/** `CloseAlreadyRequested()` selector, matched when ethers could not decode the revert. */
const CLOSE_ALREADY_REQUESTED_SELECTOR = '0xb301ef5f';
/** Wait before reading a failed top-up's channel again when its deposit was still short: about one block. */
export const LANDED_TOP_UP_RECHECK_MS = 2_000;

/** How long a one-off plan offered in a 402 stays valid for the buyer's opening auth. */
const ONE_OFF_PLAN_TTL_MS = 2 * 60_000;
/**
 * A one-off channel whose request was never paid is closed after this long,
 * releasing the buyer's reserve. Long enough to finish and download a video.
 */
export const ONE_OFF_CHANNEL_TTL_MS = 24 * 60 * 60_000;
/**
 * A channel reserved this recently may not show on-chain yet: an RPC can
 * return the reserve receipt before its reads serve that block. Within this
 * window a missing channel is checked again later instead of being evicted.
 */
export const RESERVE_VISIBILITY_GRACE_MS = 5 * 60_000;
/** A one-off channel whose request never started is closed after this long. */
export const ONE_OFF_UNCLAIMED_TTL_MS = 10 * 60_000;
/**
 * Most one-off channels a buyer may have earning the seller nothing: ended
 * unpaid since it last paid for a video, or still without an accepted create.
 * Each costs the seller a reserve and a close, so at this many the buyer waits
 * for another. Plans it has not answered count too, so parallel creates cannot
 * overshoot. Above the video plugins' default concurrency of 10. It also caps
 * the accepted jobs a buyer has not collected yet (see _uncollectedOneOffJobs).
 */
const ONE_OFF_UNPAID_LIMIT = 16;
/** Earnings below this (USDC base units, $0.01: a fixed floor above the usual gas of a reserve and a close on Base) leave a channel unpaid. */
const ONE_OFF_MIN_EARNED_USDC = 10_000;
/** Wait for another channel once a buyer is at the limit. Doubles with each further unpaid channel. */
const ONE_OFF_BACKOFF_BASE_MS = 60_000;
const ONE_OFF_BACKOFF_MAX_MS = 60 * 60_000;
/** Channels that ended longer ago than this stop counting against the buyer. */
const ONE_OFF_UNPAID_WINDOW_MS = 24 * 60 * 60_000;
/** Retry-after while a buyer is held back only by creates still being decided, which end in seconds. */
const ONE_OFF_UNDECIDED_RETRY_SECONDS = 5;
/** How often channels whose close was given up on are retried. */
export const TIMED_OUT_CLOSE_RETRY_INTERVAL_MS = 10 * 60_000;
/** Most timed-out channels retried in one pass. */
const TIMED_OUT_CLOSE_RETRY_BATCH = 20;
export { CHANNEL_ENDED_RETRY_BATCH, CHANNEL_ENDED_RETRY_MAX_MS, CHANNEL_ENDED_RETRY_MIN_MS } from './ended-channel-dispatcher.js';
/** Slow-cadence attempts with the buyer's latest auth before closing at the settled amount (~1 hour). */
const TIMED_OUT_AUTH_CLOSE_ATTEMPTS = 6;

/** Why a buyer may not start another video yet (see SellerPaymentManager.videoJobHold). */
export type VideoJobHold = {
  retryAfterSeconds: number;
  /** The one-off channels of the jobs that hold the buyer back, so the buyer can be told which jobs they are. */
  channelIds: string[];
} & (
  | { code: typeof VIDEO_JOB_HOLD_CODES.paymentPending }
  /** At the limit: `limit` is the most uncollected jobs a buyer may have. */
  | { code: typeof VIDEO_JOB_HOLD_CODES.openLimit; limit: number }
);

interface PendingOneOffPlan {
  openingReserveAmount: bigint;
  requiredCumulativeAmount: bigint;
  requestCost: bigint;
  expiresAt: number;
}

/**
 * A one-off channel's top-up the buyer signed at open (its threshold
 * SpendingAuth and the ReserveAuth for the full price), held unsent until the
 * provider accepts the create. Until then the threshold auth is not the
 * seller's to settle: a create never accepted closes the channel at 0.
 */
interface HeldOneOffTopUp {
  auth: LatestAuth;
  newMaxAmount: bigint;
  deadline: number;
  reserveAuthSig: string;
  buyerPeerId: string;
  /** The create passed its deposit check: the rest of its price counts against the buyer's other creates until the top-up is decided. */
  funded: boolean;
  /** The topUp() sent once the create was accepted, resolving true once the full price is locked. */
  toppingUp?: Promise<boolean>;
}

/** handleSpendingAuth's internal result: 'awaiting-top-up' asks it to wait for a mining top-up and retry. */
/** A buyer's signed top-up the seller has verified and will submit with topUp(). */
interface PendingTopUp {
  newMaxAmount: bigint
  deadline: number
  reserveAuthSig: string
}

/** Answering workers recorded per channel: a channel credits at most 8, so this only bounds a buyer flooding requests. */
const MAX_CHANNEL_WORKERS = 64;

type SpendingAuthOutcome = 'accepted' | 'reserved' | 'rejected' | 'awaiting-top-up';
type TopUpFailureKind = 'retryable-threshold' | 'retryable-tx-backpressure' | 'insufficient-balance' | 'non-retryable';
/** `amount`/`txHash` describe the close actually submitted on-chain, which may
 *  differ from what a caller that joined an in-flight close intended to submit. */
type CloseResult =
  | { closed: true; amount: bigint; txHash: string }
  | { closed: false; error: unknown };

/** Stored auth entry for buyer's SpendingAuth signature. */
interface LatestAuth {
  spendingAuthSig: string;
  cumulativeAmount: bigint;
  metadataHash: string;
  metadata: string;
}

/** The underlying channels contract, its EIP-712 domain and the on-chain seller address. */
interface PaymentAddresses {
  /** Underlying AntseedChannels address. */
  channels: string;
  /** The EIP-712 domain of `channels`, which buyers sign payments in. */
  domain: ReturnType<typeof makeChannelsDomain>;
  /** On-chain seller address: the configured contract behind a facade, the wallet otherwise. */
  seller: string;
}

/**
 * The channels contract could not be probed for a seller facade, so the
 * domain a payment is checked or submitted in is unknown. Transient: the
 * work is retried once the RPC answers, and counts as no failed attempt.
 */
const CHANNELS_DOMAIN_UNRESOLVED_MESSAGE = 'the channels contract could not be probed; try again shortly';

class ChannelsDomainUnresolvedError extends Error {
  constructor() {
    super(CHANNELS_DOMAIN_UNRESOLVED_MESSAGE);
  }
}

/**
 * Manages seller-side payment sessions.
 * The buyer sends a single SpendingAuth signature with a monotonically
 * increasing cumulativeAmount on every request.
 * The seller tracks spending locally and settles/closes via the contract at session end.
 */
/**
 * Whether the worker tail in `next` credits some worker more than the one in
 * `latest` does (a new worker, or a larger amount): only then is a same-amount
 * authorization newer attribution rather than an older signature.
 */
function workerTailGrows(latest: string | undefined, next: string): boolean {
  let nextTail;
  let latestTail;
  try {
    nextTail = decodeWorkerTail(next);
    latestTail = latest ? decodeWorkerTail(latest) : null;
  } catch {
    return false;
  }
  if (!nextTail) return false;
  const before = new Map((latestTail ?? []).map((entry) => [entry.worker.toLowerCase(), entry.cumulativeAmount]));
  return nextTail.some((entry) => entry.cumulativeAmount > (before.get(entry.worker.toLowerCase()) ?? 0n));
}

export class SellerPaymentManager {
  private _draining = false;
  /** Set by stopWaiting(). */
  private _waitingStopped = false;
  private readonly _signer: AbstractSigner;
  private readonly _channelsClient: ChannelsClient;
  private readonly _config: SellerPaymentConfig;
  private readonly _channelStore: ChannelStore;
  /** This node's wallet: the on-chain seller when not behind a facade. */
  private readonly _walletAddress: string;
  /**
   * The configured channels contract is a deployed AntseedChannels, so it is
   * no seller facade and needs no probe to say so.
   */
  private readonly _knownChannelsContract: boolean;
  /**
   * In-memory cache of buyer peerIds with an active payment session. Hydrated
   * sessions are included for existing hasSession() semantics; `_hydratedChannelIds`
   * lets timeout cleanup distinguish restart-only zero-auth zombies.
   */
  private readonly _activeBuyers = new Set<string>();
  private readonly _buyerDisconnectMarkers = new Map<string, object>();
  private readonly _paymentMuxFor: ((buyerPeerId: string) => PaymentMux | undefined) | undefined;

  /** Channels restored from disk before the buyer has proven it reconnected. */
  private readonly _hydratedChannelIds = new Set<string>();
  /** Per-buyer mutex to prevent concurrent handleSpendingAuth for the same buyer. */
  private readonly _buyerLocks = new Map<string, Promise<void>>();

  /** channelId -> highest accepted cumulativeAmount from buyer's SpendingAuth */
  private readonly _acceptedCumulative = new Map<string, bigint>();

  /** Called with a buyer that signed far more tokens than this seller served. */
  onBuyerFlagged?: (buyerPeerId: string, reason: string) => void;
  /** channelId -> total USDC spent so far (sum of recordSpend calls) */
  private readonly _spent = new Map<string, bigint>();
  /**
   * channelId -> tokens this seller metered: a baseline of signed counts plus
   * usage served since; null when the baseline's counts cannot be read. A
   * restart loses usage the buyer had not yet signed, so a restored channel
   * counts only usage served since (`sinceRestart`) until the first auth
   * accepted after it sets the baseline.
   */
  private readonly _meteredTokens = new Map<string, MeteredTokens | null>();

  /** channelId -> on-chain reserveMaxAmount (budget ceiling from ReserveAuth) */
  private readonly _reserveMax = new Map<string, bigint>();
  /** When each channel's ceiling was last checked against the chain (see refreshReserveMaxFromChain). */
  private readonly _reserveRefreshedAt = new Map<string, number>();
  /** channelId -> on-chain ceiling read in progress, shared by concurrent callers */
  private readonly _reserveRefreshes = new Map<string, Promise<{ ceiling: bigint; verified: boolean }>>();

  /** channelId -> latest buyer-signed auth (both sigs + cumulative values + metadata) for settle/close */
  private readonly _latestAuth = new Map<string, LatestAuth>();
  /**
   * channelId -> colony-pool workers whose answers on the channel reached the
   * buyer (recordWorkerAnswer): the only workers, besides those its latest
   * auth already credits, a new auth's attribution may name. Persisted, and
   * restored with the channel's latest auth.
   */
  private readonly _channelWorkers = new Map<string, Set<string>>();

  /**
   * channelId -> waiters blocked on acceptedCumulative reaching a target.
   * Used to hide the NeedAuth → SpendingAuth round-trip latency from the next
   * request: if a new request arrives while the prior response's NeedAuth is
   * still on the wire, the request handler parks on this waiter instead of
   * 402ing immediately. `resolve(true)` means the target was reached;
   * `resolve(false)` means the channel was evicted before that could happen.
   */
  /** Per channel: requests waiting for its accepted amount to reach a target. Each waiter removes itself when it ends. */
  private readonly _acceptedWaiters = new Map<string, Set<{ target: bigint; finish: (reached: boolean) => void }>>();

  /** channelId -> number of failed close() attempts. In-memory only; resets on node restart. */
  private readonly _closeRetryCount = new Map<string, number>();

  /**
   * One-off channel -> close reason, for closes that failed. Retried by the
   * periodic one-off check: a close sent right after reserve() can reach an RPC
   * node that has not seen the reserve yet and revert with ChannelNotActive.
   * In-memory only; after a restart the TTL checks still close the channel.
   */
  private readonly _pendingOneOffCloses = new Map<string, string>();

  /** channelId -> deferred topUp params when on-chain topUp failed (e.g. TopUpThresholdNotMet).
   *  Retried after the next SpendingAuth raises the settle amount high enough.
   *  Latest / largest top-up intent wins: if multiple deferred ReserveAuths arrive
   *  before a retry succeeds, we keep the most recent higher ceiling because it
   *  subsumes the older request. */
  private readonly _pendingTopUp = new Map<string, PendingTopUp>();
  /** Channels whose stored top-up is still to be checked since startup (a one-off channel's, or one whose RPC read failed), and one-off channels whose create was not accepted before it: the periodic check restores or closes them. */
  private readonly _topUpRestoreDeferred = new Set<string>();
  /**
   * Channels whose pending top-up stopped before submission because its latest
   * auth's signed metadata waited for the channels contract probe: the
   * periodic check runs it again, whichever path restores the metadata.
   */
  private readonly _topUpsAwaitingMetadata = new Set<string>();
  /** Channels a restart left with spend above the deposit -> until when the buyer is asked to send again what was lost (null: not asked yet). */
  private readonly _restartAsks = new Map<string, number | null>();
  /** Channels with a background topUp() running, and those asked for another meanwhile. */
  private readonly _topUpsRunning = new Map<string, Promise<void>>();
  /** SpendingAuths parked above the ceiling until a mining top-up lands, per channel. */
  private readonly _overCeilingAuths = new Map<string, Set<Promise<unknown>>>();
  /** Set once a stopping node closed its connections: nothing finished after it reaches a buyer. */
  private _connectionsClosed = false;
  private readonly _topUpsWanted = new Set<string>();
  /** channelId -> ceiling of the topUp() being submitted now. */
  private readonly _topUpInFlight = new Map<string, bigint>();
  /** AntseedChannels TOP_UP_SETTLED_THRESHOLD_BPS, read once. */
  private _topUpThreshold: Promise<bigint> | null = null;

  /** Channels that must not serve more paid work until closed/renegotiated. */
  private readonly _blockedChannels = new Set<string>();
  /** channelId -> close waiting for in-flight requests (closeSessionWhenIdle). */
  private readonly _idleCloses = new Map<string, Promise<void>>();
  /** Those of them only begun because a restart ask ran out: one stops if the channel goes on after all. */
  private readonly _restartCloses = new Set<string>();
  /** Channels with an idle settle() in flight. */
  private readonly _idleSettles = new Set<string>();
  /** channelId -> last idle settle attempt: a failing one is retried once per settle timeout. */
  private readonly _idleSettleAttemptAt = new Map<string, number>();

  /**
   * channelId -> in-flight close() result. Every close path shares this map so
   * replacement negotiation can await an existing close instead of submitting
   * a duplicate transaction.
   */
  private readonly _closingChannels = new Map<string, Promise<CloseResult>>();
  /** Running closes of one-off channels that earned nothing, until they are recorded. */
  private readonly _unusedOneOffCloses = new Set<Promise<boolean>>();

  /**
   * buyerPeerId -> number of billable requests currently being served.
   * Incremented before the provider call and decremented only after the
   * request's spend has been recorded and its NeedAuth sent, so a non-zero
   * count means "this buyer is still accumulating" and the channel must not be
   * closed out from under it.
   */
  private readonly _inFlightRequests = new Map<string, number>();

  /** channelId -> cumulative amount last successfully settled on-chain by this
   *  process. Lets the idle-settle loop skip the `getSession` RPC when the
   *  local accepted cumulative hasn't moved since our last settle. */
  private readonly _lastSettledCumulative = new Map<string, bigint>();

  /** buyerPeerId + requestId -> one-off channel terms offered in a 402. */
  private readonly _pendingOneOffPlans = new Map<string, PendingOneOffPlan>();

  /**
   * Active one-off channels. They share the channel-keyed maps above but are
   * never a buyer's session channel: they are not in `_activeBuyers`, are not
   * closed on disconnect, and never supersede the buyer's session channel.
   */
  private readonly _oneOffChannelIds = new Set<string>();
  /** One-off channels stored while their reserve() is being sent and mined. */
  private readonly _openingOneOffs = new Set<string>();

  /** One-off channel -> buyer, from the reserve until its create is accepted or the channel ends. */
  private readonly _unacceptedOneOffs = new Map<string, string>();

  /**
   * One-off channel -> its held top-up, from the reserve until the top-up is
   * decided or the channel ends. In memory only: nothing that closes or
   * settles a channel reads it, and a restart loses it, so a channel whose
   * create was not accepted before a restart closes at 0. Until the create is
   * accepted (`toppingUp` unset), its threshold auth is not the seller's.
   */
  private readonly _heldOneOffTopUps = new Map<string, HeldOneOffTopUp>();
  /** Per-buyer queue of deposit checks, so each one sees the checks before it. */
  private readonly _fundingChecks = new Map<string, Promise<unknown>>();

  private readonly _minSettleDelta: bigint;
  private readonly _settlementIdleMs: number;

  private readonly _serveWhileClosePending: boolean;

  /** Max close() retries before giving up (buyer must requestClose on-chain) */
  private static readonly MAX_CLOSE_RETRIES = 3;

  /** When timed-out channels were last retried (ms). */
  private _lastTimedOutCloseRetryAt = 0;
  /** Slow-cadence close attempts per timed-out channel, using the buyer's latest auth. */
  private readonly _timedOutCloseAttempts = new Map<string, number>();
  /** Delivers stored channel-ended notices to `onChannelEnded`; null without a listener. */
  private readonly _channelEnded: EndedChannelDispatcher | null;

  constructor(
    identity: Identity,
    config: SellerPaymentConfig,
    channelStore: ChannelStore,
    /** The buyer's live payment connection, if it is connected; the node owns these. */
    paymentMuxFor?: (buyerPeerId: string) => PaymentMux | undefined,
  ) {
    this._config = config;
    this._paymentMuxFor = paymentMuxFor;
    this._signer = identity.wallet;
    const channelsClient = new ChannelsClient({
      rpcUrl: config.rpcUrl,
      ...(config.fallbackRpcUrls ? { fallbackRpcUrls: config.fallbackRpcUrls } : {}),
      contractAddress: config.channelsContractAddress,
      evmChainId: config.chainId,
    });
    this._channelsClient = channelsClient;
    this._walletAddress = identity.wallet.address;
    this._knownChannelsContract = isDeployedChannelsContract(config.chainId, config.channelsContractAddress);
    // Probe for a seller facade in the background, so the first payment finds the answer.
    if (!this._knownChannelsContract) void channelsClient.resolveReadAddress();
    this._channelStore = channelStore;
    const onChannelEnded = config.onChannelEnded;
    this._channelEnded = onChannelEnded
      ? new EndedChannelDispatcher(channelStore, (notice) => this._callChannelEnded(notice, onChannelEnded))
      : null;
    this._settlementIdleMs = config.settlementIdleMs ?? DEFAULT_SETTLEMENT_IDLE_MS;
    this._minSettleDelta = config.minSettleDelta !== undefined
      ? BigInt(config.minSettleDelta)
      : DEFAULT_MIN_SETTLE_DELTA;

    this._serveWhileClosePending = config.serveWhileClosePending ?? false;

    // Hydrate from persisted channels
    const activeChannels = this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER);
    for (const channel of activeChannels) {
      this._meteredTokens.set(channel.sessionId, { input: 0n, output: 0n, sinceRestart: true });
      this._activeBuyers.add(channel.peerId);
      this._hydratedChannelIds.add(channel.sessionId);
      this._loadChannelWorkers(channel.sessionId);
      this._acceptedCumulative.set(channel.sessionId, BigInt(channel.authMax));
      this._spent.set(channel.sessionId, BigInt(channel.tokensDelivered));
      // Hydrate reserveMax from previousConsumption (repurposed field)
      const storedReserveMax = BigInt(channel.previousConsumption || '0');
      if (storedReserveMax > 0n) {
        this._reserveMax.set(channel.sessionId, storedReserveMax);
      }
      if (BigInt(channel.tokensDelivered) > storedReserveMax) this._restartAsks.set(channel.sessionId, null);
      // Hydrate latest auth sigs so close() works after restart
      const storedSig = settleableStoredSig(channel);
      if (storedSig) {
        this._latestAuth.set(channel.sessionId, {
          spendingAuthSig: storedSig,
          cumulativeAmount: BigInt(channel.authMax),
          metadataHash: '',
          metadata: channel.latestMetadata ?? '',
        });
      } else {
        // Only an amount the buyer signed a SpendingAuth for counts as accepted.
        this._acceptedCumulative.set(channel.sessionId, 0n);
      }
    }

    for (const channel of this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER, CHANNEL_KIND.ONE_OFF)) {
      this._oneOffChannelIds.add(channel.sessionId);
      // A channel whose create has started may be a running job, which must not count: nothing here tells them apart.
      if (channel.requestCount === 0) this._unacceptedOneOffs.set(channel.sessionId, channel.peerId);
      // Its create was not accepted before the stop: the first check closes it.
      if (channel.createPending) this._topUpRestoreDeferred.add(channel.sessionId);
      this._acceptedCumulative.set(channel.sessionId, BigInt(channel.authMax || '0'));
      this._spent.set(channel.sessionId, BigInt(channel.tokensDelivered || '0'));
      this._reserveMax.set(channel.sessionId, BigInt(channel.previousConsumption || '0'));
      const storedSig = channel.createPending ? null : settleableStoredSig(channel);
      if (storedSig) {
        this._latestAuth.set(channel.sessionId, {
          spendingAuthSig: storedSig,
          cumulativeAmount: BigInt(channel.authMax),
          metadataHash: '',
          metadata: channel.latestMetadata ?? '',
        });
      } else {
        this._acceptedCumulative.set(channel.sessionId, 0n);
      }
    }
  }

  /**
   * The underlying AntseedChannels address (the EIP-712 domain) and the
   * on-chain seller address: the configured contract behind a seller facade
   * (e.g. DiemStakingProxy), the wallet otherwise. ChannelsClient keeps a probe
   * that answered and probes again on the next call after one the RPC failed,
   * so an unresolved guess lasts only as long as the RPC failure.
   */
  private async _addresses(): Promise<PaymentAddresses | null> {
    const configured = this._channelsClient.contractAddress;
    if (this._knownChannelsContract) return this._paymentContext(configured, this._walletAddress);
    const { address: channels, resolved } = await this._channelsClient.resolveReadAddress();
    // Unresolved, the configured contract may be a seller facade: the domain
    // and the seller are unknown, and a guess would check signatures against
    // the wrong domain.
    if (!resolved) return null;
    const seller = channels.toLowerCase() !== configured.toLowerCase() ? configured : this._walletAddress;
    return this._paymentContext(channels, seller);
  }

  private _paymentContext(channels: string, seller: string): PaymentAddresses {
    return { channels, seller, domain: makeChannelsDomain(this._config.chainId, channels) };
  }

  /**
   * The addresses to verify, recover or settle a payment with, or null (with
   * a warning) while the probe has not answered.
   */
  private async _paymentAddresses(): Promise<PaymentAddresses | null> {
    const addresses = await this._addresses();
    if (!addresses) {
      debugWarn('[SellerPayment] The channels contract could not be probed for a seller facade; deferring the payment until the RPC answers');
    }
    return addresses;
  }

  /**
   * Validate hydrated channels against on-chain state.
   * Evicts channels that no longer exist or are no longer active on-chain.
   * Must be called after construction (async, cannot run in constructor).
   */
  async validateHydratedChannels(): Promise<void> {
    // Listed before anything awaits: a channel opened in this process holds its top-up from before its row is written.
    for (const channel of this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER, CHANNEL_KIND.ONE_OFF)) {
      if (channel.latestReserveAuthSig && !this._heldOneOffTopUps.has(channel.sessionId)) this._topUpRestoreDeferred.add(channel.sessionId);
    }
    await this._restoreSignedZeroMetadata();
    await this._checkOneOffChannels();
    const activeChannels = this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER);
    if (activeChannels.length === 0) return;

    const addresses = await this._addresses();
    // Unresolved, the seller is either the wallet or, behind a facade, the
    // configured contract. A channel of either stays: ending it as stale would
    // stop the seller from ever settling what its buyer signed.
    const sellerCandidates = addresses
      ? [addresses.seller]
      : [this._walletAddress, this._channelsClient.contractAddress];
    if (!addresses) {
      debugWarn('[SellerPayment] Startup validation: the seller address is unresolved; keeping channels of the wallet or the configured contract');
    }
    let evicted = 0;

    for (const channel of activeChannels) {
      try {
        const onChainState = classifyOnChainChannel(
          await this._channelsClient.getSession(channel.sessionId),
        );

        if (!onChainState.exists && this._mayNotBeVisibleYet(channel)) continue;
        if (!onChainState.exists || (onChainState.status !== 'active' && onChainState.status !== 'unknown')) {
          this._evictStaleChannel(channel.sessionId, channel.peerId, `on-chain status=${onChainState.exists ? onChainState.status : 'missing'}`);
          evicted++;
          continue;
        }

        if (!sellerCandidates.some((seller) => matchesChannelParties(onChainState.channel, channel.buyerEvmAddr, seller))) {
          this._evictStaleChannel(channel.sessionId, channel.peerId, 'on-chain parties mismatch');
          evicted++;
          continue;
        }

        // Close requested while this seller was offline — the event poller
        // starts at the current block and would miss it. Handle it as if live.
        if (this._mustStopServingForPendingClose(onChainState.channel)) {
          await this.handleCloseRequested(channel.sessionId);
          evicted++;
          continue;
        }

        // Reconcile: if on-chain settled > local spent, update local to avoid double-charging
        const onChainSettled = onChainState.channel.settled;
        const localSpent = this._spent.get(channel.sessionId) ?? 0n;
        if (onChainSettled > localSpent) {
          this._spent.set(channel.sessionId, onChainSettled);
          // Clear auth only if its cumulative is below on-chain settled: nothing can
          // submit it. One at the settled amount still closes the channel (a colony
          // pool pays the worker attribution it carries from what the channel holds),
          // and one above it settles if the buyer disconnects.
          const existingAuth = this._latestAuth.get(channel.sessionId);
          if (existingAuth && existingAuth.cumulativeAmount < onChainSettled) {
            this._latestAuth.delete(channel.sessionId);
            debugLog(`[SellerPayment] Reconciled spent for ${channel.sessionId.slice(0, 18)}...: local=${localSpent} → on-chain=${onChainSettled} (cleared stale auth, authCumulative=${existingAuth.cumulativeAmount})`);
          } else {
            debugLog(`[SellerPayment] Reconciled spent for ${channel.sessionId.slice(0, 18)}...: local=${localSpent} → on-chain=${onChainSettled}`);
          }
        }
        this._restorePendingTopUp(channel, onChainState.channel.deposit, Number(onChainState.channel.deadline));
      } catch (err) {
        debugWarn(`[SellerPayment] Failed to validate channel ${channel.sessionId.slice(0, 18)}...: ${this._formatError(err)}`);
        // Keep channel hydrated on RPC failure — periodic check will retry
        if (channel.latestReserveAuthSig) this._topUpRestoreDeferred.add(channel.sessionId);
      }
    }

    if (evicted > 0) {
      debugLog(`[SellerPayment] Startup validation: evicted ${evicted}/${activeChannels.length} stale channel(s)`);
    }
  }

  /** Reserved too recently for a missing on-chain record to mean the channel is gone. */
  private _mayNotBeVisibleYet(channel: StoredChannel): boolean {
    return Date.now() - channel.reservedAt < RESERVE_VISIBILITY_GRACE_MS;
  }

  private _evictStaleChannel(
    channelId: string,
    peerId: string,
    reason: string,
    status: typeof CHANNEL_STATUS.SETTLED | typeof CHANNEL_STATUS.TIMEOUT = CHANNEL_STATUS.SETTLED,
    settledAmount?: string,
  ): void {
    const notice = this._endChannel(channelId, status, settledAmount);
    this._forgetChannelState(channelId, { keepPendingOneOffClose: true });
    if (!this._oneOffChannelIds.delete(channelId)) this._deactivateBuyerForChannel(peerId, channelId);
    debugLog(`[SellerPayment] Evicted stale channel ${channelId.slice(0, 18)}... — ${reason}`);
    if (notice) this._deliverChannelEnded(notice);
  }

  /**
   * Store an ended channel's final status and, with a listener, its notice in
   * the same write. The notice is for `_deliverChannelEnded` once the caller's
   * own bookkeeping is done.
   */
  private _endChannel(
    channelId: string,
    status: typeof CHANNEL_STATUS.SETTLED | typeof CHANNEL_STATUS.TIMEOUT,
    settledAmount?: string,
  ): EndedChannelNotice | null {
    if (this._config.onChannelEnded) {
      const channel = this._channelStore.getChannel(channelId);
      const pool = channel ? this._config.endedChannelPool?.(channel) ?? null : null;
      return this._channelStore.endChannelWithNotice(channelId, status, settledAmount, pool);
    }
    this._channelStore.updateChannelStatus(channelId, status, settledAmount);
    return null;
  }

  /**
   * Record the seller's own close of a channel. A colony pool keeps the
   * channel's unattributed part claimable for a while after a close, so the
   * listener still has its release to make.
   */
  private _recordClosed(channelId: string, amount: bigint): void {
    const notice = this._endChannel(channelId, CHANNEL_STATUS.SETTLED, amount.toString());
    if (notice) this._deliverChannelEnded(notice);
  }

  /** Call the listener for a stored notice; the notice stays, to be tried again, until a call succeeds. */
  private _deliverChannelEnded(notice: EndedChannelNotice): void {
    this._channelEnded?.enqueue(notice);
  }

  /** The listener's call for one stored notice, with the channel's contract and its admitted worker tail. */
  private async _callChannelEnded(
    notice: EndedChannelNotice,
    onChannelEnded: NonNullable<SellerPaymentConfig['onChannelEnded']>,
  ): Promise<void | number> {
    const channelId = notice.sessionId;
    // A channel stored before its contract was recorded: the one in use now.
    let channelsAddress = notice.channelsAddress;
    if (!channelsAddress) {
      const addresses = await this._paymentAddresses();
      // The notice stays stored and is tried again.
      if (!addresses) throw new ChannelsDomainUnresolvedError();
      channelsAddress = addresses.channels;
    }
    const latestAuth = storedWorkerTailAuth(this._channelStore.getChannel(channelId), this._channelStore.getChannelWorkers(channelId));
    return onChannelEnded(channelId, channelsAddress, latestAuth, notice.poolAddress);
  }

  /**
   * For shutdown, before the channel store closes: start no more
   * channel-ended calls and wait up to `timeoutMs` for the ones running. A
   * call still running after that leaves its notice stored for the next start
   * and no longer touches the store. Resolves to whether every call finished.
   */
  async stopChannelEndedCalls(timeoutMs: number): Promise<boolean> {
    return this._channelEnded ? this._channelEnded.stop(timeoutMs) : true;
  }

  /** Remove connectivity only if it still belongs to the channel being cleaned up. */
  private _deactivateBuyerForChannel(peerId: string, channelId: string): void {
    const current = this._channelStore.getActiveChannelByPeer(peerId, CHANNEL_ROLE.SELLER);
    if (!current || current.sessionId === channelId) {
      this._activeBuyers.delete(peerId);
      if (current) this._buyerDisconnectMarkers.set(peerId, {});
      else this._buyerDisconnectMarkers.delete(peerId);
    }
  }

  /**
   * Submit at most one close transaction per channel and share its outcome.
   * Callers that join an in-flight close receive the amount that close actually
   * submitted, not the one they asked for — persist that, not `amount`.
   */
  private _submitClose(channelId: string, amount: bigint, submit: () => Promise<string>): Promise<CloseResult> {
    return this._registerClose(channelId, () => submit().then(
      (txHash: string) => ({ closed: true as const, amount, txHash }),
      (error: unknown) => ({ closed: false as const, error }),
    ));
  }

  /**
   * Run `start` as the channel's one close operation, or join the one in
   * flight. While it is registered, the channel counts as closing: requests
   * wait for it and a retained channel is not reactivated.
   */
  private _registerClose(channelId: string, start: () => Promise<CloseResult>): Promise<CloseResult> {
    const existing = this._closingChannels.get(channelId);
    if (existing) return existing;

    const operation = start();
    this._closingChannels.set(channelId, operation);
    void operation.finally(() => {
      if (this._closingChannels.get(channelId) === operation) {
        this._closingChannels.delete(channelId);
      }
    });
    return operation;
  }

  /**
   * Restore a persisted SpendingAuth after in-memory cleanup. This prevents the
   * timeout checker from mistaking an active channel with a durable signed auth
   * for a zero-auth zombie and closing it at the already-settled amount.
   */
  private _restorePersistedSpendingAuth(channel: StoredChannel): bigint | null {
    const persistedCumulative = BigInt(channel.authMax || '0');
    const storedSig = settleableStoredSig(channel);
    if (persistedCumulative <= 0n || !storedSig) {
      return null;
    }

    this._acceptedCumulative.set(channel.sessionId, persistedCumulative);
    this._meteredTokens.set(channel.sessionId, { input: 0n, output: 0n, sinceRestart: true });
    this._latestAuth.set(channel.sessionId, {
      spendingAuthSig: storedSig,
      cumulativeAmount: persistedCumulative,
      metadataHash: '',
      metadata: channel.latestMetadata ?? '',
    });
    this._spent.set(channel.sessionId, BigInt(channel.tokensDelivered || '0'));

    const storedReserveMax = BigInt(channel.previousConsumption || '0');
    if (storedReserveMax > 0n) {
      this._reserveMax.set(channel.sessionId, storedReserveMax);
    }

    this._hydratedChannelIds.delete(channel.sessionId);
    this._notifyAcceptedUpdate(channel.sessionId, persistedCumulative);
    debugLog(`[SellerPayment] Restored persisted SpendingAuth for ${channel.sessionId.slice(0, 18)}... cumulative=${persistedCumulative}`);
    return persistedCumulative;
  }

  /**
   * Block until `acceptedCumulative(channelId)` reaches `target`, or `timeoutMs`
   * elapses. Returns true if the target was reached, false on timeout. Used by
   * the request handler to wait out the buyer's NeedAuth → SpendingAuth round
   * trip when a follow-up request arrives before the catch-up auth has landed.
   * Aborting `signal` ends the wait at once with false and unregisters it.
   */
  awaitAcceptedAtLeast(channelId: string, target: bigint, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const accepted = this._acceptedCumulative.get(channelId) ?? 0n;
    if (accepted >= target) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const waiters = this._acceptedWaiters.get(channelId) ?? new Set();
      this._acceptedWaiters.set(channelId, waiters);
      // The one exit, however the wait ends: it unregisters the waiter and cleans up after it.
      const finish = (reached: boolean): void => {
        if (!waiters.delete(waiter)) return;
        if (waiters.size === 0 && this._acceptedWaiters.get(channelId) === waiters) this._acceptedWaiters.delete(channelId);
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        resolve(reached);
      };
      const waiter = { target, finish };
      const giveUp = (): void => finish(false);
      waiters.add(waiter);
      const timer = setTimeout(giveUp, timeoutMs);
      signal?.addEventListener('abort', giveUp, { once: true });
    });
  }

  private _notifyAcceptedUpdate(channelId: string, newAccepted: bigint): void {
    const waiters = this._acceptedWaiters.get(channelId);
    if (!waiters) return;
    // A finished waiter removes itself; deleting from a Set while iterating it is safe.
    for (const waiter of waiters) {
      if (newAccepted >= waiter.target) waiter.finish(true);
    }
  }

  /**
   * Wake all waiters for a channel with `reached=false` — the target can no
   * longer be reached (channel evicted, settled, or closed). Preserves the
   * `awaitAcceptedAtLeast` contract: `true` only when the target was actually
   * hit, `false` otherwise.
   */
  private _releaseAcceptedWaiters(channelId: string): void {
    const waiters = this._acceptedWaiters.get(channelId);
    if (!waiters) return;
    for (const waiter of waiters) waiter.finish(false);
  }

  get channelsClient(): ChannelsClient {
    return this._channelsClient;
  }

  // ── SpendingAuth handler ─────────────────────────────────────

  private _buyerLockKey(buyerPeerId: string, channelId: string, isOneOff: boolean): string {
    return isOneOff ? `${buyerPeerId}\n${channelId.toLowerCase()}` : buyerPeerId;
  }

  /**
   * Handle incoming SpendingAuth from a buyer.
   * First auth: verify SpendingAuth, reserve on-chain, send AuthAck.
   * Subsequent: verify SpendingAuth signature, validate monotonic increase, persist.
   */
  async handleSpendingAuth(
    buyerPeerId: string,
    payload: SpendingAuthPayload,
    paymentMux: PaymentMux,
  ): Promise<'accepted' | 'reserved' | 'rejected'> {
    const disconnectMarker = this._buyerDisconnectMarkers.get(buyerPeerId);
    // Per-buyer mutex: serialize concurrent auths for the same buyer. A one-off
    // channel gets its own lock so opening it (reserve + topUp on-chain) never
    // delays the buyer's session-channel auths.
    const isOneOff = payload.oneOffRequestId != null || this._oneOffChannelIds.has(payload.channelId);
    const lockKey = this._buyerLockKey(buyerPeerId, payload.channelId, isOneOff);
    const runLocked = async (allowTopUpWait: boolean): Promise<SpendingAuthOutcome> => {
      const existing = this._buyerLocks.get(lockKey);
      let outcome: SpendingAuthOutcome = 'rejected';
      const lock = (existing ?? Promise.resolve()).then(async () => {
        outcome = isOneOff
          ? await this._handleOneOffSpendingAuth(buyerPeerId, payload, paymentMux)
          : await this._handleSpendingAuthInner(buyerPeerId, payload, paymentMux, disconnectMarker, allowTopUpWait);
      });
      const tail = lock.catch(() => {});
      this._buyerLocks.set(lockKey, tail);
      try {
        await lock;
      } finally {
        if (isOneOff && this._buyerLocks.get(lockKey) === tail) this._buyerLocks.delete(lockKey);
      }
      return outcome;
    };
    const first = await runLocked(true);
    if (first !== 'awaiting-top-up') return first;
    // Only a top-up that is mining covers this auth: wait for it with the
    // lock released, so this buyer's other auths and requests keep moving,
    // then judge the auth again against the new ceiling. The one that lands
    // can be a lower one, with the top-up this auth needs queued behind it:
    // keep waiting, within the same budget.
    const deadline = Date.now() + OVER_CEILING_AUTH_WAIT_MS;
    const parked = (async () => {
      let result: SpendingAuthOutcome = first;
      while (result === 'awaiting-top-up') {
        await this.waitForTopUp(payload.channelId, Math.max(0, deadline - Date.now()), BigInt(payload.cumulativeAmount));
        result = await runLocked(Date.now() < deadline);
      }
      return result;
    })();
    // A close must not settle below an auth the buyer already signed: it
    // waits for the parked ones (see _waitForOverCeilingAuths).
    const channelKey = payload.channelId;
    let set = this._overCeilingAuths.get(channelKey);
    if (!set) this._overCeilingAuths.set(channelKey, set = new Set());
    set.add(parked);
    try {
      return await parked;
    } finally {
      set.delete(parked);
      if (set.size === 0 && this._overCeilingAuths.get(channelKey) === set) this._overCeilingAuths.delete(channelKey);
    }
  }

  /**
   * Close a channel whose buyer has SpendingAuths parked behind a mining
   * top-up: wait for them to be judged, then close at the latest accepted
   * auth. Runs as the registered close operation, so no new request is
   * admitted on the channel while it waits.
   */
  private async _closeAfterParkedAuths(channelId: string, retries: number): Promise<CloseResult> {
    await this._waitForOverCeilingAuths(channelId, OVER_CEILING_AUTH_WAIT_MS);
    const repair = this._restoreSignedMetadataIfMissing(channelId);
    if (repair && !(await repair)) {
      return { closed: false, error: new ChannelsDomainUnresolvedError() };
    }
    const { amount, metadata, sig } = this._getSettleParams(channelId);
    debugLog(`[SellerPayment] Closing channel ${channelId.slice(0, 18)}... cumulative=${amount} after parked auths (attempt ${retries + 1}/${SellerPaymentManager.MAX_CLOSE_RETRIES})`);
    try {
      const txHash = await this._channelsClient.close(this._signer, channelId, amount, metadata, sig);
      return { closed: true, amount, txHash };
    } catch (error) {
      return { closed: false, error };
    }
  }

  /**
   * Wait (up to `timeoutMs`) for the SpendingAuths parked above the ceiling
   * of a channel until a mining top-up lands. A close on buyer disconnect
   * runs while a top-up is mining; settling before those auths are accepted
   * would close at the old ceiling and leave delivered work unpaid.
   */
  private async _waitForOverCeilingAuths(channelId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const parked = this._overCeilingAuths.get(channelId);
      const remaining = deadline - Date.now();
      if (!parked || parked.size === 0 || remaining <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); });
      try {
        await Promise.race([Promise.allSettled([...parked]), timedOut]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Wait for any in-flight SpendingAuth processing for this buyer to complete.
   * Used by the request handler so a budget check doesn't race an on-chain top-up
   * (whose follow-up auths are queued behind the per-buyer mutex).
   */
  async waitForPendingAuths(buyerPeerId: string): Promise<void> {
    const pending = this._buyerLocks.get(buyerPeerId);
    if (pending) {
      await pending;
    }
  }

  private async _handleSpendingAuthInner(
    buyerPeerId: string,
    payload: SpendingAuthPayload,
    paymentMux: PaymentMux,
    disconnectMarker: object | undefined,
    allowTopUpWait = false,
  ): Promise<SpendingAuthOutcome> {
    const buyerEvmAddr = peerIdToAddress(buyerPeerId);
    try {
      const channelId = payload.channelId;
      const cumulativeAmount = BigInt(payload.cumulativeAmount);
      const existingCumulative = this._acceptedCumulative.get(channelId);

      if (!this._metadataMatchesHash(payload)) {
        debugWarn(
          `[SellerPayment] Rejecting SpendingAuth: metadataHash mismatch ` +
          `channel=${channelId.slice(0, 18)}...`,
        );
        return 'rejected';
      }

      // The signature check below only proves the sender signed the auth, not
      // that the channel is theirs. An auth from one buyer must never move
      // another buyer's channel: it would raise what that buyer may spend
      // with an authorization the contract cannot settle.
      const owner = existingCumulative !== undefined ? this._channelStore.getChannel(channelId)?.peerId : undefined;
      if (owner !== undefined && owner !== buyerPeerId) {
        debugWarn(
          `[SellerPayment] Rejecting SpendingAuth for a channel another buyer owns: ` +
          `channel=${channelId.slice(0, 18)}... sender=${buyerPeerId.slice(0, 12)}...`,
        );
        return 'rejected';
      }
      if (existingCumulative !== undefined && !(await this._signedTokensServed(buyerPeerId, channelId, payload.metadata))) {
        debugWarn(`[SellerPayment] Rejecting SpendingAuth: signed token counts exceed what was served channel=${channelId.slice(0, 18)}...`);
        return 'rejected';
      }

      const addresses = await this._paymentAddresses();
      if (!addresses) return 'rejected';
      const channelsDomain = addresses.domain;

      if (existingCumulative === undefined) {
        // No new channels (reserve or recovery) once shutdown has begun.
        if (this._draining) return 'rejected';
        // Hex in another case names the same on-chain channel: it must not read
        // as an unknown channel, which would start over with nothing spent.
        const sameChannel = this._channelStore.getChannelIgnoringCase(channelId);
        if (sameChannel && sameChannel.sessionId !== channelId) {
          debugWarn(`[SellerPayment] Rejecting SpendingAuth naming channel ${sameChannel.sessionId.slice(0, 18)}... in another case`);
          return 'rejected';
        }
        // A channel this seller already closed stays closed: a lagging RPC
        // node can still report it active, and recovering it would block the
        // buyer's replacement channel. No chain read is needed to say so.
        if (sameChannel?.status === CHANNEL_STATUS.SETTLED) {
          debugLog(`[SellerPayment] SpendingAuth for closed channel ${channelId.slice(0, 18)}... — rejected`);
          return 'rejected';
        }
        // Opened, or being opened, for one video: it never becomes the buyer's session channel.
        if (sameChannel?.channelKind === CHANNEL_KIND.ONE_OFF) {
          debugWarn(`[SellerPayment] Rejecting SpendingAuth for ${channelId.slice(0, 18)}...: it is a one-off channel`);
          return 'rejected';
        }
        const hasReserveFields = payload.reserveSalt != null
          || payload.reserveMaxAmount != null
          || payload.reserveDeadline != null;

        if (!hasReserveFields) {
          const recovered = await this._recoverOnChainSession(
            buyerPeerId,
            buyerEvmAddr,
            payload,
            cumulativeAmount,
            paymentMux,
            addresses,
          );
          if (recovered) {
            return 'accepted';
          }
        }

        // ── First SpendingAuth: verify ReserveAuth and reserve on-chain ──
        // The buyer signs ReserveAuth(channelId, maxAmount, deadline) to bind escrow terms.
        const reserveMaxAmount = payload.reserveMaxAmount ? BigInt(payload.reserveMaxAmount) : cumulativeAmount;
        const reserveDeadline = payload.reserveDeadline ?? (Math.floor(Date.now() / 1000) + 3600);
        const reserveMsg = {
          channelId,
          maxAmount: reserveMaxAmount,
          deadline: BigInt(reserveDeadline),
        };
        const reserveRecovered = recoverContractSigner(channelsDomain, RESERVE_AUTH_TYPES, reserveMsg, payload.spendingAuthSig);
        if (reserveRecovered?.toLowerCase() !== buyerEvmAddr.toLowerCase()) {
          debugWarn(`[SellerPayment] Invalid ReserveAuth signature: recovered=${reserveRecovered} expected=${buyerEvmAddr}`);
          return 'rejected';
        }
        debugLog(`[SellerPayment] ReserveAuth verified for buyer ${buyerPeerId.slice(0, 12)}...`);

        const superseded = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
        if (superseded && superseded.sessionId !== channelId) {
          const closed = await this._closeSupersededChannel(superseded);
          if (!closed) {
            debugWarn(
              `[SellerPayment] Cannot reserve replacement channel ${channelId.slice(0, 18)}... ` +
              `while prior channel ${superseded.sessionId.slice(0, 18)}... remains active`,
            );
            return 'rejected';
          }
        }

        const reserveSalt = payload.reserveSalt ?? channelId;
        await this._reserveWithBackpressureRetry(buyerPeerId, channelId, (beforeSend) => this._channelsClient.reserve(
          this._signer,
          buyerEvmAddr,
          reserveSalt,
          reserveMaxAmount,
          BigInt(reserveDeadline),
          payload.spendingAuthSig,
          beforeSend,
        ));

        // Store new session (sessionId field stores channelId for backward compat)
        const now = Date.now();
        const { seller: sellerEvmAddr, channels: channelsAddress } = addresses;
        const session: StoredChannel = {
          sessionId: channelId,
          peerId: buyerPeerId,
          role: CHANNEL_ROLE.SELLER,
          sellerEvmAddr,
          channelsAddress,
          buyerEvmAddr,
          nonce: 0,
          authMax: '0',
          previousConsumption: reserveMaxAmount.toString(), // repurposed: stores reserveMax
          deadline: reserveDeadline,
          previousSessionId: '',
          tokensDelivered: '0',
          requestCount: 0,
          reservedAt: now,
          settledAt: null,
          settledAmount: null,
          status: CHANNEL_STATUS.ACTIVE,
          latestBuyerSig: payload.spendingAuthSig,
          // The initial signature is a ReserveAuth, not a SpendingAuth. Keep it
          // out of the persisted SpendingAuth column so restart hydration cannot
          // restore it under the wrong EIP-712 type and repeatedly fail close().
          latestSpendingAuthSig: null,
          latestMetadata: payload.metadata,
          createdAt: now,
          updatedAt: now,
        };
        // Note: do NOT store the ReserveAuth sig as spendingAuthSig in _latestAuth.
        // The ReserveAuth uses a different EIP-712 type and will fail
        // _verifySpendingAuth in close(). A real SpendingAuth will arrive
        // via the NeedAuth flow after the first request is served.
        // Start accepted at 0 — the buyer's _cumulativeAmount also starts at 0.
        // The reserve ceiling (reserveMaxAmount) bounds what can be spent;
        // accepted grows from NeedAuth-driven SpendingAuths.
        this._activateSession(
          session,
          buyerPeerId,
          0n,
          reserveMaxAmount,
          0n,
          {
            spendingAuthSig: '',
            cumulativeAmount: 0n,
            metadataHash: payload.metadataHash,
            metadata: payload.metadata,
          },
        );

        // Send AuthAck
        paymentMux.sendAuthAck({
          channelId,
        });

        debugLog(`[SellerPayment] AuthAck sent for channel ${channelId.slice(0, 18)}...`);
        return 'reserved';
      } else if (
        payload.reserveMaxAmount
        && BigInt(payload.reserveMaxAmount) > (this._reserveMax.get(channelId) ?? 0n)
      ) {
        // ── Top-up: buyer is extending the reserve ceiling ──
        const newMaxAmount = BigInt(payload.reserveMaxAmount);
        const topUpDeadline = payload.reserveDeadline ?? (Math.floor(Date.now() / 1000) + 3600);
        const currentReserveMax = this._reserveMax.get(channelId) ?? 0n;

        // Verify as ReserveAuth (not SpendingAuth)
        const reserveMsg = {
          channelId,
          maxAmount: newMaxAmount,
          deadline: BigInt(topUpDeadline),
        };
        const recovered = recoverContractSigner(channelsDomain, RESERVE_AUTH_TYPES, reserveMsg, payload.spendingAuthSig);
        if (recovered?.toLowerCase() !== buyerEvmAddr.toLowerCase()) {
          debugWarn(`[SellerPayment] Invalid top-up ReserveAuth signature: recovered=${recovered} expected=${buyerEvmAddr}`);
          return 'rejected';
        }

        // The on-chain topUp() runs outside this per-buyer lock, once the
        // contract will accept it: with Base's block time and RPC latency a
        // topUp() takes seconds, and every auth and request for this buyer
        // waits on the lock. Until it lands, serving uses the current ceiling.
        debugLog(`[SellerPayment] Top-up verified: channel=${channelId.slice(0, 18)}... ceiling ${currentReserveMax} → ${newMaxAmount}`);
        // A replay of the top-up being submitted right now adds nothing.
        if (newMaxAmount <= (this._topUpInFlight.get(channelId) ?? 0n)) return 'accepted';
        this._storePendingTopUp(channelId, {
          newMaxAmount,
          deadline: topUpDeadline,
          reserveAuthSig: payload.spendingAuthSig,
        });
        this._scheduleTopUp(buyerPeerId, channelId);
        return 'accepted';
      } else {
        // ── Subsequent SpendingAuth: verify SpendingAuth signature ──
        const metadataMsg = {
          channelId,
          cumulativeAmount,
          metadataHash: payload.metadataHash,
        };
        const metadataRecovered = recoverContractSigner(channelsDomain, SPENDING_AUTH_TYPES, metadataMsg, payload.spendingAuthSig);
        if (metadataRecovered?.toLowerCase() !== buyerEvmAddr.toLowerCase()) {
          debugWarn(`[SellerPayment] Invalid SpendingAuth signature: recovered=${metadataRecovered} expected=${buyerEvmAddr}`);
          return 'rejected';
        }

        // Validate monotonic (equal = idempotent retransmit)
        if (cumulativeAmount < existingCumulative) {
          debugWarn(
            `[SellerPayment] Rejecting non-monotonic SpendingAuth: ` +
            `new=${cumulativeAmount} existing=${existingCumulative} channel=${channelId.slice(0, 18)}...`,
          );
          return 'rejected';
        }
        const requiresReactivation = !this._activeBuyers.has(buyerPeerId) || this._hydratedChannelIds.has(channelId);
        if (cumulativeAmount === existingCumulative) {
          if (requiresReactivation
            && !await this._validateRetainedChannel(buyerPeerId, channelId, cumulativeAmount, addresses.seller, disconnectMarker)) {
            return 'rejected';
          }
          // Same amount, new metadata: the buyer re-signed its headroom to
          // attribute it (e.g. a Colony worker tail). Keep the newer signature
          // so settlement carries it; the pool pays attribution a settlement
          // could not cover at the next one, so nothing is lost if this amount
          // was already settled.
          const retained = this._latestAuth.get(channelId);
          if (retained && retained.metadataHash.toLowerCase() !== payload.metadataHash.toLowerCase()) {
            const problem = this._workerTailProblem(channelId, cumulativeAmount, payload.metadata);
            if (problem) {
              debugWarn(`[SellerPayment] Rejecting SpendingAuth re-signed at cumulative=${cumulativeAmount}: ${problem} channel=${channelId.slice(0, 18)}...`);
              return 'rejected';
            }
            this._retainAuth(channelId, cumulativeAmount, payload);
            debugLog(`[SellerPayment] SpendingAuth re-signed at cumulative=${cumulativeAmount} with new metadata — retained`);
          } else {
            debugLog(`[SellerPayment] Idempotent SpendingAuth (same cumulative=${cumulativeAmount}) — accepted`);
          }
          this._acknowledgeRetainedChannel(buyerPeerId, channelId, paymentMux, disconnectMarker);
          return 'accepted';
        }

        // An auth below what the seller has spent is still accepted: it only
        // raises what the seller can claim. With requests in parallel, another
        // one often finishes between a NeedAuth and the buyer's answer, so the
        // answer is behind by then; rejecting it left the accepted amount stuck
        // and parked every later request. Serving stays gated on spent <=
        // accepted (see the request handler), so this never serves more.
        const spent = this._spent.get(channelId) ?? 0n;
        if (cumulativeAmount < spent) {
          debugLog(
            `[SellerPayment] SpendingAuth behind spend, accepted: ` +
            `cumulative=${cumulativeAmount} < spent=${spent} channel=${channelId.slice(0, 18)}...`,
          );
        }

        // Reject if cumulative exceeds the on-chain deposit. Pending topUps do
        // not count here: until topUp() succeeds, the extra funds are not
        // locked, and accepting an over-reserve SpendingAuth would leave the
        // seller with an auth the contract cannot settle.
        let currentReserveMax = this._reserveMax.get(channelId) ?? 0n;
        const pendingTopUpForCheck = this._pendingTopUp.get(channelId);
        // The buyer signs up to a top-up it sent: while that topUp() is mining,
        // ask the caller to wait for it (with the lock released) instead of
        // rejecting an auth only the new ceiling covers.
        if (allowTopUpWait && currentReserveMax > 0n && cumulativeAmount > currentReserveMax && this._topUpsRunning.has(channelId)) {
          return 'awaiting-top-up';
        }
        if (currentReserveMax > 0n && cumulativeAmount > currentReserveMax) {
          currentReserveMax = await this.refreshReserveMaxFromChain(channelId);
        }
        if (currentReserveMax > 0n && cumulativeAmount > currentReserveMax) {
          debugWarn(
            `[SellerPayment] Rejecting SpendingAuth exceeding deposit ceiling: ` +
            `cumulative=${cumulativeAmount} > reserveMax=${currentReserveMax}` +
            `${pendingTopUpForCheck ? ` (pending topUp to ${pendingTopUpForCheck.newMaxAmount})` : ''} channel=${channelId.slice(0, 18)}...`,
          );
          return 'rejected';
        }

        // Checked here, with no await before the auth is kept, so a payment a
        // worker was shown in the meantime (admitWorkerPayment) is counted.
        const problem = this._workerTailProblem(channelId, cumulativeAmount, payload.metadata);
        if (problem) {
          debugWarn(`[SellerPayment] Rejecting SpendingAuth at cumulative=${cumulativeAmount}: ${problem} channel=${channelId.slice(0, 18)}...`);
          return 'rejected';
        }

        // Update tracking
        this._acceptedCumulative.set(channelId, cumulativeAmount);
        this._retainAuth(channelId, cumulativeAmount, payload);
        this._notifyAcceptedUpdate(channelId, cumulativeAmount);

        debugLog(`[SellerPayment] Budget updated: channel=${channelId.slice(0, 18)}... cumulative=${cumulativeAmount}`);

        // A deferred topUp may be accepted now that more is authorized.
        if (this._pendingTopUp.has(channelId)) this._scheduleTopUp(buyerPeerId, channelId);

        if (requiresReactivation
          && await this._validateRetainedChannel(buyerPeerId, channelId, cumulativeAmount, addresses.seller, disconnectMarker)) {
          this._acknowledgeRetainedChannel(buyerPeerId, channelId, paymentMux, disconnectMarker);
        }
        return 'accepted';
      }
    } catch (err) {
      debugWarn(`[SellerPayment] Failed to process SpendingAuth: ${this._formatError(err)}`);
      return 'rejected';
    }
  }

  /** Keep `payload` as the channel's latest SpendingAuth, in memory and in the channel store. */
  private _retainAuth(channelId: string, cumulativeAmount: bigint, payload: SpendingAuthPayload): void {
    this._latestAuth.set(channelId, {
      spendingAuthSig: payload.spendingAuthSig,
      cumulativeAmount,
      metadataHash: payload.metadataHash,
      metadata: payload.metadata,
    });
    this._persistLatestAuth(channelId, payload, payload.cumulativeAmount);
  }

  /** Write `auth` as the channel's latest authorization in the channel store, its amount as `storedAmount`. */
  private _persistLatestAuth(channelId: string, auth: { spendingAuthSig: string; metadata: string }, storedAmount: string): void {
    const session = this._channelStore.getChannel(channelId);
    if (!session) return;
    const raised = BigInt(storedAmount) > BigInt(session.authMax || '0');
    session.authMax = storedAmount;
    session.latestBuyerSig = auth.spendingAuthSig;
    session.latestSpendingAuthSig = auth.spendingAuthSig;
    session.latestMetadata = auth.metadata;
    session.updatedAt = Date.now();
    this._channelStore.upsertChannel(session);
    // A replay of the auth held before the restart may lack the usage served
    // but not yet signed then: only an auth for more sets the baseline.
    const restored = this._meteredTokens.get(channelId);
    const signed = restored?.sinceRestart && raised ? signedTokens(auth.metadata) : null;
    if (restored && signed) {
      this._meteredTokens.set(channelId, { input: signed.input + restored.input, output: signed.output + restored.output });
    }
  }

  /**
   * Why a buyer's auth at `cumulativeAmount` over `metadata` must not become
   * the channel's latest (what the seller settles), null when it may. A colony
   * pool's workers are shown the buyer's payment with each request and serve
   * on its attribution; the pool settles the auth it holds last. So that auth
   * must credit every worker at least what the one it replaces did (which in
   * turn covered every payment a worker was shown: admitWorkerPayment), must
   * add up to no more than it signs, and may name only workers recorded
   * serving the channel. Otherwise a buyer could show a worker one
   * attribution and have the pool settle another that pays someone else.
   */
  private _workerTailProblem(channelId: string, cumulativeAmount: bigint, metadata: string): string | null {
    const latest = this._latestAuth.get(channelId);
    const floor = latest?.metadata ? decodeWorkerTail(latest.metadata) : null;
    const known = this._channelWorkers.get(channelId) ?? new Set<string>();
    try {
      return workerTailProblem(metadata, cumulativeAmount, floor, known);
    } catch {
      return 'its metadata is not valid hex';
    }
  }

  /**
   * A colony-pool worker's answer to a request on `channelId` reached the
   * buyer: the buyer may now credit that worker on the channel.
   */
  recordWorkerAnswer(channelId: string, worker: string): void {
    if (!this._acceptedCumulative.has(channelId)) return;
    let workers = this._channelWorkers.get(channelId);
    if (!workers) this._channelWorkers.set(channelId, workers = new Set());
    const lower = worker.toLowerCase();
    if (workers.has(lower) || workers.size >= MAX_CHANNEL_WORKERS) return;
    // On disk before it is admitted, so a restart never forgets a worker an auth may credit.
    this._channelStore.addChannelWorker(channelId, lower);
    workers.add(lower);
  }

  /** Restore the workers recorded serving `channelId`. */
  private _loadChannelWorkers(channelId: string): void {
    const workers = this._channelStore.getChannelWorkers(channelId);
    if (workers.length > 0) this._channelWorkers.set(channelId, new Set(workers));
  }

  /**
   * Admit the payment (`pay`) a buyer's colony-pool request carries for
   * `channelId` before its worker is sent the request: the worker serves on
   * what that payment attributes to it, so the auth this seller settles must
   * pay at least that. A payment ahead of the channel's latest auth is taken
   * as the buyer's SpendingAuth (it is one); then the latest auth must cover
   * the payment, and every later auth must cover the latest
   * (_workerTailProblem). Returns why the request must not be served, or null.
   */
  async admitWorkerPayment(
    buyerPeerId: string,
    channelId: string,
    pay: WorkerPayment,
    paymentMux: PaymentMux,
  ): Promise<string | null> {
    const cumulativeAmount = BigInt(pay.cumulativeAmount);
    let latest = this._latestAuth.get(channelId);
    if (!latest || cumulativeAmount > latest.cumulativeAmount
      || (cumulativeAmount === latest.cumulativeAmount && latest.metadata.toLowerCase() !== pay.metadata.toLowerCase())) {
      await this.handleSpendingAuth(buyerPeerId, {
        channelId,
        cumulativeAmount: pay.cumulativeAmount,
        metadataHash: keccak256(pay.metadata),
        metadata: pay.metadata,
        spendingAuthSig: pay.signature,
      }, paymentMux);
      latest = this._latestAuth.get(channelId);
    }
    if (!latest || latest.cumulativeAmount < cumulativeAmount) {
      return 'the payment this request carries is not one this seller holds';
    }
    if (latest.metadata.toLowerCase() === pay.metadata.toLowerCase()) return null;
    try {
      const problem = workerTailProblem(latest.metadata || '0x', latest.cumulativeAmount, decodeWorkerTail(pay.metadata));
      return problem ? `the payment this request carries credits a worker more than this seller's latest authorization: ${problem}` : null;
    } catch {
      return 'the payment this request carries is malformed';
    }
  }

  /**
   * Verify a reserve batch: a threshold SpendingAuth within the opening
   * reserve plus a ReserveAuth for a larger final ceiling, both signed by the
   * buyer. Returns the SpendingAuth to submit with topUp(), or null.
   */
  private _verifyReserveBatch(
    channelId: string,
    batch: NonNullable<SpendingAuthPayload['reserveBatch']>,
    openingReserve: bigint,
    buyerEvmAddr: string,
    channelsDomain: ReturnType<typeof makeChannelsDomain>,
  ): LatestAuth | null {
    const cumulativeAmount = BigInt(batch.cumulativeAmount);
    const finalReserveMax = BigInt(batch.maxAmount);
    if (
      cumulativeAmount <= 0n
      || cumulativeAmount > openingReserve
      || finalReserveMax <= openingReserve
      || keccak256(batch.metadata) !== batch.metadataHash
    ) {
      debugWarn(`[SellerPayment] Invalid reserve batch for channel ${channelId.slice(0, 18)}...`);
      return null;
    }
    const spendingRecovered = recoverContractSigner(channelsDomain, SPENDING_AUTH_TYPES, {
      channelId,
      cumulativeAmount,
      metadataHash: batch.metadataHash,
    }, batch.spendingAuthSig);
    const topUpRecovered = recoverContractSigner(channelsDomain, RESERVE_AUTH_TYPES, {
      channelId,
      maxAmount: finalReserveMax,
      deadline: BigInt(batch.deadline),
    }, batch.reserveAuthSig);
    if (
      spendingRecovered?.toLowerCase() !== buyerEvmAddr.toLowerCase()
      || topUpRecovered?.toLowerCase() !== buyerEvmAddr.toLowerCase()
    ) {
      debugWarn(`[SellerPayment] Invalid reserve batch signatures for channel ${channelId.slice(0, 18)}...`);
      return null;
    }
    return {
      spendingAuthSig: batch.spendingAuthSig,
      cumulativeAmount,
      metadataHash: batch.metadataHash,
      metadata: batch.metadata,
    };
  }

  // ── One-off channels ──────────────────────────────────────────

  /**
   * Offer a one-off channel for a single request (a video create). The plan is
   * what the buyer must sign; the opening SpendingAuth is only accepted when it
   * matches a plan this seller offered for the same buyer and requestId.
   * Returns null once offered, or, offering nothing, the seconds the buyer must
   * wait (see oneOffRetryAfterSeconds).
   */
  registerOneOffPlan(buyerPeerId: string, requestId: string, plan: OneOffChannelPlan): number | null {
    const retryAfterSeconds = this.oneOffRetryAfterSeconds(buyerPeerId, requestId);
    if (retryAfterSeconds !== null) return retryAfterSeconds;
    this._pendingOneOffPlans.set(oneOffPlanKey(buyerPeerId, requestId), {
      openingReserveAmount: BigInt(plan.openingReserveAmount),
      requiredCumulativeAmount: BigInt(plan.requiredCumulativeAmount),
      requestCost: BigInt(plan.requestCost),
      expiresAt: Date.now() + ONE_OFF_PLAN_TTL_MS,
    });
    return null;
  }

  /**
   * Seconds this buyer must wait for another one-off channel, or null when it
   * may have one now. The seller pays for every channel before its provider
   * sees the create, so a buyer whose creates keep ending without a job would
   * otherwise spend the seller's gas for nothing. Offering a request its own
   * plan again adds nothing, so `requestId` is left out of the count.
   */
  oneOffRetryAfterSeconds(buyerPeerId: string, requestId: string): number | null {
    const now = Date.now();
    const undecided = this._undecidedOneOffs(buyerPeerId, requestId, now);
    const { count, lastEndedAt } = this._channelStore.getUnpaidOneOffChannels(
      buyerPeerId, CHANNEL_ROLE.SELLER, now - ONE_OFF_UNPAID_WINDOW_MS, ONE_OFF_MIN_EARNED_USDC,
    );
    if (count + undecided < ONE_OFF_UNPAID_LIMIT) return null;
    // At the limit a buyer gets one channel at a time, each after a longer wait.
    const waitMs = count < ONE_OFF_UNPAID_LIMIT
      ? 0
      : lastEndedAt + Math.min(ONE_OFF_BACKOFF_BASE_MS * 2 ** (count + undecided - ONE_OFF_UNPAID_LIMIT), ONE_OFF_BACKOFF_MAX_MS) - now;
    if (waitMs > 0) return Math.ceil(waitMs / 1_000);
    return undecided > 0 ? ONE_OFF_UNDECIDED_RETRY_SECONDS : null;
  }

  /** Creates offered a plan or a channel whose answer is not in yet, other than this request's own. */
  private _undecidedOneOffs(buyerPeerId: string, requestId: string, now: number): number {
    const buyerPlans = oneOffPlanKey(buyerPeerId, '');
    const thisPlan = oneOffPlanKey(buyerPeerId, requestId);
    let undecided = 0;
    for (const [key, pending] of this._pendingOneOffPlans) {
      if (pending.expiresAt <= now) this._pendingOneOffPlans.delete(key);
      else if (key.startsWith(buyerPlans) && key !== thisPlan) undecided += 1;
    }
    for (const buyer of this._unacceptedOneOffs.values()) {
      if (buyer === buyerPeerId) undecided += 1;
    }
    return undecided;
  }

  /**
   * Why this buyer may not start another video yet because of its own earlier
   * jobs here, or null. Jobs the provider accepted are paid only once the buyer
   * collects them, while the seller pays its upstream as soon as they run. A
   * delivered video the buyer has not signed for holds it back; so does having
   * as many uncollected jobs as the limit, counting creates still being decided
   * so parallel ones cannot pass it. A single old job does not: it may be stuck
   * upstream, which the buyer cannot fix. Only this buyer's own channels are counted.
   */
  videoJobHold(buyerPeerId: string, requestId: string): VideoJobHold | null {
    const now = Date.now();
    const jobs = this._uncollectedOneOffJobs(buyerPeerId);
    if (jobs.unpaidDeliveries.length > 0) {
      return { code: VIDEO_JOB_HOLD_CODES.paymentPending, retryAfterSeconds: ONE_OFF_UNDECIDED_RETRY_SECONDS, channelIds: jobs.unpaidDeliveries };
    }
    // Creates still being decided alone are a burst that ends in seconds; oneOffRetryAfterSeconds answers those.
    if (jobs.open.length > 0 && jobs.open.length + this._undecidedOneOffs(buyerPeerId, requestId, now) >= ONE_OFF_UNPAID_LIMIT) {
      return { code: VIDEO_JOB_HOLD_CODES.openLimit, retryAfterSeconds: ONE_OFF_UNDECIDED_RETRY_SECONDS, limit: ONE_OFF_UNPAID_LIMIT, channelIds: jobs.open };
    }
    return null;
  }

  /**
   * The buyer's accepted video jobs still on an active channel: `open` not yet
   * delivered, and `unpaidDeliveries` delivered but not yet signed for. A job is delivered
   * once its price is spent on the channel (nothing is spent before), and paid
   * once the buyer's signed amount covers that.
   */
  private _uncollectedOneOffJobs(buyerPeerId: string): { open: string[]; unpaidDeliveries: string[] } {
    const jobs = { open: [] as string[], unpaidDeliveries: [] as string[] };
    for (const channel of this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER, CHANNEL_KIND.ONE_OFF)) {
      if (channel.peerId !== buyerPeerId || channel.requestCount === 0) continue;
      if (!this._oneOffChannelIds.has(channel.sessionId) || this._unacceptedOneOffs.has(channel.sessionId)) continue;
      const spent = this._spent.get(channel.sessionId) ?? 0n;
      const accepted = this._acceptedCumulative.get(channel.sessionId) ?? 0n;
      if (spent > accepted) {
        jobs.unpaidDeliveries.push(channel.sessionId);
      } else if (spent === 0n) {
        jobs.open.push(channel.sessionId);
      }
    }
    return jobs;
  }

  /**
   * This channel's create was accepted: the channel is in use, so it stops
   * counting against the buyer. A held top-up becomes the seller's: its
   * threshold auth (the serious fee) is stored as the channel's latest auth,
   * settleable from the opening reserve, and topUp() locks the rest of the price.
   */
  markOneOffCreateAccepted(channelId: string): void {
    const held = this._heldOneOffTopUps.get(channelId);
    const channel = this._channelStore.getChannel(channelId);
    if (channel?.createPending) {
      channel.createPending = false;
      this._channelStore.upsertChannel(channel);
    }
    this._unacceptedOneOffs.delete(channelId);
    if (!held || held.toppingUp || !channel || !this._oneOffChannelIds.has(channelId)) return;
    this._acceptedCumulative.set(channelId, held.auth.cumulativeAmount);
    this._latestAuth.set(channelId, held.auth);
    this._channelStore.upsertChannel({
      ...channel,
      authMax: held.auth.cumulativeAmount.toString(),
      latestBuyerSig: held.auth.spendingAuthSig,
      latestSpendingAuthSig: held.auth.spendingAuthSig,
      latestMetadata: held.auth.metadata,
      updatedAt: Date.now(),
    });
    this._submitOneOffTopUp(channelId, held);
  }

  /** The active one-off channel opened for this buyer's request, or null. */
  getOneOffChannelForRequest(buyerPeerId: string, requestId: string): StoredChannel | null {
    const channel = this._channelStore.getOneOffChannelByRequest(buyerPeerId, CHANNEL_ROLE.SELLER, requestId);
    if (!channel || channel.status !== CHANNEL_STATUS.ACTIVE || !this._oneOffChannelIds.has(channel.sessionId)) return null;
    return channel;
  }

  /** Any channel this seller tracks, active or not. */
  getChannel(channelId: string): StoredChannel | null {
    return this._channelStore.getChannel(channelId);
  }

  isOneOffChannel(channelId: string): boolean {
    return this._oneOffChannelIds.has(channelId);
  }

  /**
   * Mark the one-off channel's single request as started. Returns false when
   * it already ran, so a resent request cannot start a second job on it.
   */
  claimOneOffChannel(channelId: string): boolean {
    const channel = this._channelStore.getChannel(channelId);
    if (!channel || !this._oneOffChannelIds.has(channelId) || channel.status !== CHANNEL_STATUS.ACTIVE) return false;
    if (channel.requestCount > 0) return false;
    this._channelStore.upsertChannel({ ...channel, requestCount: 1, updatedAt: Date.now() });
    return true;
  }

  /**
   * Close a one-off channel with the buyer's latest SpendingAuth (or the
   * already-settled amount when there is none), releasing the rest of the
   * reserve to the buyer. Used once the request is paid, and when it failed
   * or was abandoned.
   */
  closeOneOffChannel(channelId: string, reason: string): Promise<boolean> {
    const unused = this._channelStore.getChannel(channelId)?.createPending
      || (this.getCumulativeSpend(channelId) === 0n && this.getAcceptedCumulative(channelId) === 0n);
    const closing = this._closeOneOffChannel(channelId, reason);
    if (unused) {
      this._unusedOneOffCloses.add(closing);
      const done = (): void => { this._unusedOneOffCloses.delete(closing); };
      closing.then(done, done);
    }
    return closing;
  }

  /**
   * The stop accepts no create any more: every one-off channel still without an accepted one is closed at
   * zero now, without waiting for its buyer or provider. A close that does not get through before the
   * seller exits is made at the next start (`createPending`).
   */
  closeUnacceptedOneOffs(): void {
    for (const channelId of this._unacceptedOneOffs.keys()) {
      if (!this._oneOffChannelIds.has(channelId) || this._closingChannels.has(channelId)) continue;
      void this.closeOneOffChannel(channelId, 'cut off by the shutdown').catch((err) => {
        debugWarn(`[SellerPayment] Failed to close one-off channel ${channelId.slice(0, 18)}...: ${this._formatError(err)}`);
      });
    }
  }

  private async _closeOneOffChannel(channelId: string, reason: string): Promise<boolean> {
    // A topUp() still mining is waited for, so the close never races it.
    const toppingUp = this._heldOneOffTopUps.get(channelId)?.toppingUp;
    if (toppingUp) await toppingUp.catch(() => false);
    // A channel closed before its create was accepted never settles the held threshold auth.
    this._heldOneOffTopUps.delete(channelId);
    if (!this._oneOffChannelIds.has(channelId)) return false;
    const channel = this._channelStore.getChannel(channelId);
    if (!channel) return false;
    const retries = this._closeRetryCount.get(channelId) ?? 0;
    if (retries >= SellerPaymentManager.MAX_CLOSE_RETRIES) {
      debugWarn(`[SellerPayment] One-off close failed ${retries} times for ${channelId.slice(0, 18)}... — leaving it to the buyer's requestClose()`);
      this._channelStore.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
      this._forgetChannel(channelId, channel.peerId);
      return false;
    }
    const repair = this._restoreSignedMetadataIfMissing(channelId);
    if (repair) {
      if (!(await repair)) {
        // Closed on a later pass, once the domain its auth was signed in is known.
        this._pendingOneOffCloses.set(channelId, reason);
        return false;
      }
      if (!this._oneOffChannelIds.has(channelId)) return false;
    }
    const { amount, metadata, sig } = this._getSettleParams(channelId);
    debugLog(`[SellerPayment] Closing one-off channel ${channelId.slice(0, 18)}... at ${amount} (${reason})`);
    const closeResult = await this._submitClose(
      channelId,
      amount,
      () => this._channelsClient.close(this._signer, channelId, amount, metadata, sig),
    );
    if (!closeResult.closed) {
      if (!this._isRetryableTxSubmissionFailure(closeResult.error)) this._closeRetryCount.set(channelId, retries + 1);
      this._pendingOneOffCloses.set(channelId, reason);
      debugWarn(`[SellerPayment] Failed to close one-off channel ${channelId.slice(0, 18)}...: ${this._formatError(closeResult.error)}`);
      return false;
    }
    // A caller that joined this close may have recorded it already.
    if (!this._oneOffChannelIds.has(channelId)) return true;
    this._recordClosed(channelId, closeResult.amount);
    this._closeRetryCount.delete(channelId);
    this._forgetChannel(channelId, channel.peerId);
    return true;
  }

  private async _handleOneOffSpendingAuth(
    buyerPeerId: string,
    payload: SpendingAuthPayload,
    paymentMux: PaymentMux,
  ): Promise<'accepted' | 'reserved' | 'rejected'> {
    try {
      if (!this._metadataMatchesHash(payload)) {
        debugWarn(`[SellerPayment] Rejecting one-off SpendingAuth: metadataHash mismatch channel=${payload.channelId.slice(0, 18)}...`);
        return 'rejected';
      }
      // A one-off channel pays for a video, which serves no text tokens.
      if (signsTextTokens(payload.metadata)) {
        debugWarn(`[SellerPayment] Rejecting one-off SpendingAuth: signs text tokens channel=${payload.channelId.slice(0, 18)}...`);
        return 'rejected';
      }
      const addresses = await this._paymentAddresses();
      if (!addresses) return 'rejected';
      if (this._oneOffChannelIds.has(payload.channelId)) {
        return await this._acceptOneOffSpendingAuth(buyerPeerId, payload, addresses.domain);
      }
      // As for session channels: none is opened once shutdown has begun.
      if (this._draining) return 'rejected';
      return await this._openOneOffChannel(buyerPeerId, payload, paymentMux, addresses);
    } catch (err) {
      debugWarn(`[SellerPayment] Failed to process one-off SpendingAuth: ${this._formatError(err)}`);
      // A channel that never opened costs nothing. One that did stays counted until it ends.
      if (!this._oneOffChannelIds.has(payload.channelId)) this._unacceptedOneOffs.delete(payload.channelId);
      return 'rejected';
    }
  }

  /**
   * Open a one-off channel: reserve() the opening amount. For a price above
   * it, the buyer's threshold auth and top-up are held, and topUp() to the full
   * price is sent only once the provider accepts the create
   * (markOneOffCreateAccepted): a create never accepted costs the buyer
   * nothing. Never touches the buyer's session channel.
   */
  private async _openOneOffChannel(
    buyerPeerId: string,
    payload: SpendingAuthPayload,
    paymentMux: PaymentMux,
    addresses: PaymentAddresses,
  ): Promise<'reserved' | 'rejected'> {
    const { seller: sellerEvmAddr, channels: channelsAddress, domain: channelsDomain } = addresses;
    const requestId = payload.oneOffRequestId;
    const channelId = payload.channelId;
    const buyerEvmAddr = peerIdToAddress(buyerPeerId);
    if (!requestId || !payload.reserveSalt || !payload.reserveMaxAmount || payload.reserveDeadline == null) {
      debugWarn(`[SellerPayment] Rejecting one-off auth without reserve fields for ${channelId.slice(0, 18)}...`);
      return 'rejected';
    }
    // Nothing awaits from here until the row is written: neither the plan nor the id can be taken in between.
    const planKey = oneOffPlanKey(buyerPeerId, requestId);
    const plan = this._pendingOneOffPlans.get(planKey);
    if (!plan || plan.expiresAt <= Date.now()) {
      debugWarn(`[SellerPayment] Rejecting one-off channel ${channelId.slice(0, 18)}...: no offered plan for request ${requestId}`);
      return 'rejected';
    }
    if (this._channelStore.getOneOffChannelByRequest(buyerPeerId, CHANNEL_ROLE.SELLER, requestId)?.status === CHANNEL_STATUS.ACTIVE) {
      debugWarn(`[SellerPayment] Rejecting one-off channel ${channelId.slice(0, 18)}...: request ${requestId} already has one`);
      return 'rejected';
    }
    // The contract opens an id only once, and the row stored below must not replace another channel's.
    if (this._channelStore.getChannelIgnoringCase(channelId)) {
      debugWarn(`[SellerPayment] Rejecting one-off channel ${channelId.slice(0, 18)}...: the id is already in use`);
      return 'rejected';
    }

    const openingReserve = BigInt(payload.reserveMaxAmount);
    const reserveDeadline = payload.reserveDeadline;
    if (openingReserve !== plan.openingReserveAmount) {
      debugWarn(`[SellerPayment] One-off opening reserve ${openingReserve} does not match plan ${plan.openingReserveAmount}`);
      return 'rejected';
    }
    const reserveRecovered = recoverContractSigner(channelsDomain, RESERVE_AUTH_TYPES, {
      channelId,
      maxAmount: openingReserve,
      deadline: BigInt(reserveDeadline),
    }, payload.spendingAuthSig);
    if (reserveRecovered?.toLowerCase() !== buyerEvmAddr.toLowerCase()) {
      debugWarn(`[SellerPayment] Invalid one-off ReserveAuth signature: recovered=${reserveRecovered} expected=${buyerEvmAddr}`);
      return 'rejected';
    }

    const batch = payload.reserveBatch;
    let latestAuth: LatestAuth = { spendingAuthSig: '', cumulativeAmount: 0n, metadataHash: payload.metadataHash, metadata: payload.metadata };
    let finalReserve = openingReserve;
    let finalDeadline = reserveDeadline;
    if (plan.requiredCumulativeAmount > 0n) {
      if (!batch) {
        debugWarn(`[SellerPayment] One-off channel ${channelId.slice(0, 18)}... needs a reserve batch`);
        return 'rejected';
      }
      const verified = this._verifyReserveBatch(channelId, batch, openingReserve, buyerEvmAddr, channelsDomain);
      if (
        !verified
        || signsTextTokens(batch.metadata)
        || verified.cumulativeAmount !== plan.requiredCumulativeAmount
        || BigInt(batch.maxAmount) !== plan.requestCost
      ) {
        debugWarn(`[SellerPayment] One-off reserve batch does not match plan for ${channelId.slice(0, 18)}...`);
        return 'rejected';
      }
      latestAuth = verified;
      finalReserve = plan.requestCost;
      finalDeadline = batch.deadline;
    } else if (batch || openingReserve !== plan.requestCost) {
      debugWarn(`[SellerPayment] Unexpected one-off reserve batch for ${channelId.slice(0, 18)}...`);
      return 'rejected';
    }
    this._pendingOneOffPlans.delete(planKey);

    // Counted before the reserve goes out, so a parallel create sees it.
    this._unacceptedOneOffs.set(channelId, buyerPeerId);
    const now = Date.now();
    // Held before the row is written, so the startup recovery never takes this
    // channel for one whose held top-up a restart lost.
    if (batch) {
      this._heldOneOffTopUps.set(channelId, {
        auth: latestAuth,
        newMaxAmount: finalReserve,
        deadline: finalDeadline,
        reserveAuthSig: batch.reserveAuthSig,
        buyerPeerId,
        funded: false,
      });
    }
    // Recorded at the opening reserve, with no SpendingAuth: until its create
    // is accepted, the channel can only be closed at 0. A held top-up stores
    // only its ReserveAuth, which moves no money on its own; it marks the
    // channel so a restart before accept closes it at 0. Stored before reserve()
    // is sent: one mined after this seller is gone is then still found.
    this._channelStore.upsertChannel({
      sessionId: channelId,
      peerId: buyerPeerId,
      role: CHANNEL_ROLE.SELLER,
      channelKind: CHANNEL_KIND.ONE_OFF,
      oneOffRequestId: requestId,
      sellerEvmAddr,
      channelsAddress,
      buyerEvmAddr,
      nonce: 0,
      authMax: '0',
      previousConsumption: openingReserve.toString(), // repurposed: stores reserveMax
      deadline: reserveDeadline,
      previousSessionId: '',
      tokensDelivered: '0',
      requestCount: 0,
      reservedAt: now,
      settledAt: null,
      settledAmount: null,
      status: CHANNEL_STATUS.ACTIVE,
      latestBuyerSig: payload.spendingAuthSig,
      latestSpendingAuthSig: null,
      latestMetadata: payload.metadata,
      createPending: true,
      ...(batch ? {
        reserveMaxAmount: finalReserve.toString(),
        latestReserveAuthSig: batch.reserveAuthSig,
        latestReserveDeadline: finalDeadline,
      } : {}),
      createdAt: now,
      updatedAt: now,
    });
    this._openingOneOffs.add(channelId);
    let broadcast = false;
    try {
      await this._reserveWithBackpressureRetry(buyerPeerId, channelId, async (beforeSend) => {
        try {
          return await this._channelsClient.reserve(
            this._signer,
            buyerEvmAddr,
            payload.reserveSalt!,
            openingReserve,
            BigInt(reserveDeadline),
            payload.spendingAuthSig,
            (broadcasting) => {
              beforeSend();
              broadcast = broadcasting;
            },
          );
        } catch (err) {
          // Before the retry delay: a stop that begins during it ends the retries with nothing sent.
          if (this._isRefusedTx(err)) broadcast = false;
          throw err;
        }
      });
    } catch (err) {
      if (broadcast) {
        // It can still be mined: the row stays, and the one-off check closes the channel once the chain shows it.
        this._heldOneOffTopUps.delete(channelId);
        this._topUpRestoreDeferred.add(channelId);
      } else {
        this._dropUnopenedOneOff(channelId);
      }
      throw err;
    } finally {
      this._openingOneOffs.delete(channelId);
    }
    this._oneOffChannelIds.add(channelId);
    this._acceptedCumulative.set(channelId, 0n);
    this._reserveMax.set(channelId, openingReserve);
    this._spent.set(channelId, 0n);
    this._latestAuth.set(channelId, { spendingAuthSig: '', cumulativeAmount: 0n, metadataHash: payload.metadataHash, metadata: payload.metadata });

    // Whether the buyer's deposits still cover the rest of the price is
    // checked when the create is claimed (fundOneOffCreate), just before it runs.
    paymentMux.sendAuthAck({ channelId });
    // Mined after shutdown had begun: its create is only refused, so the reserve goes back now.
    if (this._draining) {
      void this.closeOneOffChannel(channelId, 'seller shutting down').catch((err) => {
        debugWarn(`[SellerPayment] Failed to close one-off channel ${channelId.slice(0, 18)}...: ${this._formatError(err)}`);
      });
    }
    debugLog(`[SellerPayment] One-off channel ${channelId.slice(0, 18)}... opened for request ${requestId} (reserve=${openingReserve}${batch ? `, top-up to ${finalReserve} held until the create is accepted` : ''})`);
    return 'reserved';
  }

  /** Forget a one-off channel whose reserve() can't be mined: it costs nobody anything, so it doesn't count against the buyer. */
  private _dropUnopenedOneOff(channelId: string): void {
    this._oneOffChannelIds.delete(channelId);
    this._topUpRestoreDeferred.delete(channelId);
    const stored = this._channelStore.getChannel(channelId);
    if (stored?.channelKind === CHANNEL_KIND.ONE_OFF && stored.createPending) {
      this._forgetChannelState(channelId);
      this._channelStore.deleteChannel(channelId);
      return;
    }
    // Meanwhile the buyer opened a session channel under this id: its row and its accounting stay.
    this._unacceptedOneOffs.delete(channelId);
    this._heldOneOffTopUps.delete(channelId);
  }

  /** Whether a one-off channel the chain does not show can still appear: its reserve() was sent and its ReserveAuth has not expired. */
  private _reserveMayStillLand(channel: StoredChannel): boolean {
    return channel.createPending === true
      && Date.now() < Math.min(channel.deadline * 1_000 + RESERVE_VISIBILITY_GRACE_MS, channel.reservedAt + ONE_OFF_CHANNEL_TTL_MS);
  }

  /**
   * Whether the buyer's available deposits cover `amount` more, on top of the
   * top-ups this seller already counts on for the buyer's other creates, by a
   * read-only call. A failed read does not.
   */
  private async _buyerCoversTopUp(buyerPeerId: string, buyerEvmAddr: string, amount: bigint, channelId: string): Promise<boolean> {
    const read = this._config.readBuyerAvailableDeposit;
    if (!read) return true;
    try {
      const available = await read(buyerEvmAddr);
      const committed = this._committedOneOffTopUps(buyerPeerId, channelId);
      if (available >= amount + committed) return true;
      debugWarn(`[SellerPayment] One-off channel ${channelId.slice(0, 18)}...: buyer deposits ${available} do not cover the rest of the price ${amount}${committed > 0n ? ` plus ${committed} for its other videos` : ''}`);
    } catch (err) {
      debugWarn(`[SellerPayment] Could not read buyer deposits for one-off channel ${channelId.slice(0, 18)}...: ${this._formatError(err)}`);
    }
    return false;
  }

  /** The rest of the price of this buyer's other creates that passed their deposit check and whose topUp() is not decided yet. */
  private _committedOneOffTopUps(buyerPeerId: string, exceptChannelId: string): bigint {
    let committed = 0n;
    for (const [channelId, held] of this._heldOneOffTopUps) {
      if (channelId === exceptChannelId || !held.funded || held.buyerPeerId !== buyerPeerId) continue;
      const rest = held.newMaxAmount - (this._reserveMax.get(channelId) ?? 0n);
      if (rest > 0n) committed += rest;
    }
    return committed;
  }

  /** Run one deposit check for this buyer after the ones before it. */
  private _queueFundingCheck<T>(buyerPeerId: string, check: () => Promise<T>): Promise<T> {
    const previous = this._fundingChecks.get(buyerPeerId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(check);
    const tail = run.catch(() => undefined);
    this._fundingChecks.set(buyerPeerId, tail);
    void tail.then(() => { if (this._fundingChecks.get(buyerPeerId) === tail) this._fundingChecks.delete(buyerPeerId); });
    return run;
  }

  /**
   * Check, as the create is about to run, that the buyer's deposits still
   * cover the rest of its price, counting the buyer's other creates here that
   * passed this check and are not topped up yet. A create that passes counts
   * against the next ones until its topUp() is decided. True for a channel
   * with nothing left to lock.
   */
  async fundOneOffCreate(channelId: string): Promise<boolean> {
    const channel = this._channelStore.getChannel(channelId);
    if (!channel || !this._oneOffChannelIds.has(channelId)) return false;
    // Being closed, or left over from before a restart and about to be.
    if (this._topUpRestoreDeferred.has(channelId) || this._closingChannels.has(channelId) || this._pendingOneOffCloses.has(channelId)) return false;
    const held = this._heldOneOffTopUps.get(channelId);
    // Needing a top-up and holding none means the held part was lost: the channel only closes now.
    if (!held || held.toppingUp) return !channel.latestReserveAuthSig || !!channel.latestSpendingAuthSig;
    const amount = held.newMaxAmount - (this._reserveMax.get(channelId) ?? 0n);
    return this._queueFundingCheck(channel.peerId, async () => {
      const covered = await this._buyerCoversTopUp(channel.peerId, channel.buyerEvmAddr, amount, channelId);
      if (!covered || this._heldOneOffTopUps.get(channelId) !== held) return false;
      held.funded = true;
      return true;
    });
  }

  /**
   * Whether a create the provider just accepted on this one-off channel may be
   * handed out: the channel is still open and not closing, and a top-up it
   * needs is still held. A job on a channel closed under its create could
   * never be charged.
   */
  oneOffCreateAcceptable(channelId: string): boolean {
    const channel = this._channelStore.getChannel(channelId);
    if (!channel || channel.status !== CHANNEL_STATUS.ACTIVE || !this._oneOffChannelIds.has(channelId)) return false;
    if (this._closingChannels.has(channelId) || this._pendingOneOffCloses.has(channelId)) return false;
    const held = this._heldOneOffTopUps.get(channelId);
    return !channel.latestReserveAuthSig || !!channel.latestSpendingAuthSig || (held !== undefined && !held.toppingUp);
  }

  /**
   * Whether this one-off channel can pay `amount`: its reserve, or the
   * top-up held for it, which is sent once the create is accepted.
   */
  oneOffChannelCovers(channelId: string, amount: bigint): boolean {
    const held = this._heldOneOffTopUps.get(channelId)?.newMaxAmount ?? 0n;
    const reserve = this._reserveMax.get(channelId) ?? 0n;
    return (held > reserve ? held : reserve) >= amount;
  }

  /**
   * Submit a one-off channel's top-up once its create was accepted, in the
   * background. If it does not land, the channel stays open at the opening
   * reserve with the threshold auth as its latest: the serious fee is what it
   * can earn, and it counts against the buyer like any job not paid for (the
   * open-jobs limit, and the payment-pending hold once delivered) until it
   * closes at the fee (failed job, CloseRequested or the TTL).
   */
  private _submitOneOffTopUp(channelId: string, held: HeldOneOffTopUp): void {
    let closeRequested = false;
    const run = (async (): Promise<boolean> => {
      try {
        await this._retryUntilChannelVisible(channelId, 'top-up', () => this._channelsClient.topUp(
          this._signer,
          channelId,
          held.auth.cumulativeAmount,
          held.auth.metadata,
          held.auth.spendingAuthSig,
          held.newMaxAmount,
          BigInt(held.deadline),
          held.reserveAuthSig,
        ));
      } catch (err) {
        debugWarn(`[SellerPayment] One-off top-up after accept failed for ${channelId.slice(0, 18)}...: ${this._formatError(err)}`);
        // A submission that timed out may still have landed.
        let landed = false;
        try {
          const state = classifyOnChainChannel(await this._channelsClient.getSession(channelId));
          landed = state.exists && state.channel.deposit >= held.newMaxAmount;
          closeRequested = state.exists && state.channel.closeRequestedAt > 0n;
        } catch { /* not landed as far as can be told */ }
        if (!landed) return false;
      }
      this._recordOneOffTopUp(channelId, held.newMaxAmount, held.deadline, held.auth.cumulativeAmount);
      return true;
    })();
    held.toppingUp = run;
    this._heldOneOffTopUps.set(channelId, held);
    void run.then(async (landed) => {
      // Decided: the record goes, and the rest of its price no longer counts against the buyer's other creates.
      if (this._heldOneOffTopUps.get(channelId) === held) this._heldOneOffTopUps.delete(channelId);
      if (landed || !this._oneOffChannelIds.has(channelId)) return;
      // Not sent again: the stored top-up is forgotten, and a restart leaves the channel as it is.
      this._clearPersistedTopUp(channelId, held.newMaxAmount);
      if (closeRequested) {
        // The buyer asked to close (topUp() reverts CloseAlreadyRequested): claim the fee before its grace period ends.
        if (!(await this.closeOneOffChannel(channelId, 'close requested'))) {
          debugWarn(`[SellerPayment] Failed to close one-off channel ${channelId.slice(0, 18)}... after a close request; the one-off check retries the close`);
        }
        return;
      }
      debugWarn(`[SellerPayment] One-off channel ${channelId.slice(0, 18)}... stays at its opening reserve: the job can earn only the serious fee`);
    }).catch((err) => {
      debugWarn(`[SellerPayment] One-off top-up follow-up failed for ${channelId.slice(0, 18)}...: ${this._formatError(err)}`);
    });
  }

  /** The one-off channel's full price is locked on-chain: raise its ceiling and forget the stored top-up. */
  private _recordOneOffTopUp(channelId: string, newMaxAmount: bigint, deadline: number, settled: bigint): void {
    if (!this._oneOffChannelIds.has(channelId)) return;
    this._updateReserveCeiling(channelId, newMaxAmount, deadline);
    if (settled > 0n) this._lastSettledCumulative.set(channelId, settled);
    this._clearPersistedTopUp(channelId, newMaxAmount);
  }

  /**
   * After a restart, finish the top-up of a one-off channel whose create was
   * accepted before the stop: one the chain already applied is recorded, one
   * it did not is sent again with the stored signatures. False, with nothing
   * sent and the stored top-up kept, while the latest auth's signed metadata
   * waits for the channels contract probe: the contract would reject the auth
   * with other bytes, and a failed top-up is forgotten. The caller retries on
   * its next pass.
   */
  private async _resumeOneOffTopUp(channel: StoredChannel, onChainDeposit: bigint): Promise<boolean> {
    const channelId = channel.sessionId;
    const newMaxAmount = BigInt(channel.reserveMaxAmount ?? '0');
    const deadline = channel.latestReserveDeadline ?? channel.deadline;
    if (onChainDeposit >= newMaxAmount) {
      this._recordOneOffTopUp(channelId, onChainDeposit, deadline, BigInt(channel.authMax || '0'));
      return true;
    }
    const repair = this._restoreSignedMetadataIfMissing(channelId);
    if (repair && !(await repair)) {
      debugLog(`[SellerPayment] Deferring one-off top-up after restart: channel=${channelId.slice(0, 18)}... its auth's signed metadata waits for the channels contract probe`);
      return false;
    }
    // Read after the repair: a newer auth may have arrived meanwhile, with its own metadata.
    const auth = this._latestAuth.get(channelId);
    if (!auth?.spendingAuthSig || !channel.latestReserveAuthSig) return true;
    debugLog(`[SellerPayment] Resuming one-off top-up after restart: channel=${channelId.slice(0, 18)}... newMax=${newMaxAmount}`);
    this._submitOneOffTopUp(channelId, {
      auth, newMaxAmount, deadline, reserveAuthSig: channel.latestReserveAuthSig, buyerPeerId: channel.peerId, funded: true,
    });
    return true;
  }

  /**
   * Accept a later SpendingAuth on a one-off channel. Once it covers the
   * recorded charge, the request is paid and the channel is closed at once.
   */
  private async _acceptOneOffSpendingAuth(
    buyerPeerId: string,
    payload: SpendingAuthPayload,
    channelsDomain: ReturnType<typeof makeChannelsDomain>,
  ): Promise<'accepted' | 'rejected'> {
    const channelId = payload.channelId;
    const cumulativeAmount = BigInt(payload.cumulativeAmount);
    // A delivery can come before the topUp() after accept lands; judge its auth against the ceiling it sets.
    const toppingUp = this._heldOneOffTopUps.get(channelId)?.toppingUp;
    if (toppingUp) await toppingUp.catch(() => false);
    const channel = this._channelStore.getChannel(channelId);
    if (!channel || channel.peerId !== buyerPeerId || channel.status !== CHANNEL_STATUS.ACTIVE) return 'rejected';
    const recovered = recoverContractSigner(channelsDomain, SPENDING_AUTH_TYPES, {
      channelId,
      cumulativeAmount,
      metadataHash: payload.metadataHash,
    }, payload.spendingAuthSig);
    if (recovered?.toLowerCase() !== peerIdToAddress(buyerPeerId).toLowerCase()) {
      debugWarn(`[SellerPayment] Invalid one-off SpendingAuth signature for ${channelId.slice(0, 18)}...`);
      return 'rejected';
    }
    const accepted = this._acceptedCumulative.get(channelId) ?? 0n;
    const spent = this._spent.get(channelId) ?? 0n;
    const reserveMax = this._reserveMax.get(channelId) ?? 0n;
    // The buyer signs once, for the delivered video. Anything earlier would only keep an unused channel from closing at zero.
    if (spent === 0n || channel.createPending || this._topUpRestoreDeferred.has(channelId)) {
      debugWarn(`[SellerPayment] Rejecting one-off SpendingAuth: nothing was charged on ${channelId.slice(0, 18)}... yet`);
      return 'rejected';
    }
    if (cumulativeAmount < accepted || cumulativeAmount < spent || cumulativeAmount > reserveMax) {
      debugWarn(`[SellerPayment] Rejecting one-off SpendingAuth cumulative=${cumulativeAmount} (accepted=${accepted} spent=${spent} reserve=${reserveMax})`);
      return 'rejected';
    }
    if (cumulativeAmount > accepted) {
      const auth: LatestAuth = {
        spendingAuthSig: payload.spendingAuthSig,
        cumulativeAmount,
        metadataHash: payload.metadataHash,
        metadata: payload.metadata,
      };
      this._acceptedCumulative.set(channelId, cumulativeAmount);
      this._latestAuth.set(channelId, auth);
      this._channelStore.upsertChannel({
        ...channel,
        authMax: cumulativeAmount.toString(),
        latestBuyerSig: payload.spendingAuthSig,
        latestSpendingAuthSig: payload.spendingAuthSig,
        latestMetadata: payload.metadata,
        updatedAt: Date.now(),
      });
      this._notifyAcceptedUpdate(channelId, cumulativeAmount);
    }
    if (spent > 0n && cumulativeAmount >= spent) {
      await this.closeOneOffChannel(channelId, 'request paid');
    }
    return 'accepted';
  }

  /** Close one-off channels that are gone on-chain, unpaid past their TTL, or never used. */
  private async _checkOneOffChannels(): Promise<void> {
    const now = Date.now();
    for (const channel of this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER, CHANNEL_KIND.ONE_OFF)) {
      // Decided by the reserve() still running for it.
      if (this._openingOneOffs.has(channel.sessionId)) continue;
      try {
        const state = classifyOnChainChannel(await this._channelsClient.getSession(channel.sessionId));
        if (!state.exists && (this._mayNotBeVisibleYet(channel) || this._reserveMayStillLand(channel))) continue;
        if (!state.exists && channel.createPending) {
          debugLog(`[SellerPayment] One-off channel ${channel.sessionId.slice(0, 18)}... was never opened on-chain`);
          this._dropUnopenedOneOff(channel.sessionId);
          continue;
        }
        if (!state.exists || (state.status !== 'active' && state.status !== 'unknown')) {
          // What the chain settled is what the channel earned, even if its close was never recorded here.
          this._evictStaleChannel(
            channel.sessionId,
            channel.peerId,
            `one-off on-chain status=${state.exists ? state.status : 'missing'}`,
            CHANNEL_STATUS.SETTLED,
            state.exists ? state.channel.settled.toString() : undefined,
          );
          continue;
        }
        // The chain read awaited: the create may have been claimed, or the channel closed, meanwhile.
        const live = this._channelStore.getChannel(channel.sessionId);
        if (!live || live.status !== CHANNEL_STATUS.ACTIVE) continue;
        // Or a session channel opened under its id: the video never did.
        if (live.channelKind !== CHANNEL_KIND.ONE_OFF) continue;
        this._oneOffChannelIds.add(channel.sessionId);
        // Stored with a top-up before this start: the restart lost its held part. Kept until a read shows the channel.
        if (this._topUpRestoreDeferred.delete(channel.sessionId)) {
          if (live.createPending || !live.latestSpendingAuthSig) {
            // Its create was not accepted before the stop: the channel earns nothing.
            await this.closeOneOffChannel(channel.sessionId, 'restarted before the create was accepted');
            continue;
          }
          // Marked again while its auth's signed metadata waits for the probe: a later pass resumes it.
          if (!(await this._resumeOneOffTopUp(live, state.channel.deposit))) this._topUpRestoreDeferred.add(channel.sessionId);
        }
        const age = now - channel.reservedAt;
        const spent = this._spent.get(channel.sessionId) ?? 0n;
        const accepted = this._acceptedCumulative.get(channel.sessionId) ?? 0n;
        const pendingClose = this._pendingOneOffCloses.get(channel.sessionId);
        if (spent > 0n && accepted >= spent) {
          await this.closeOneOffChannel(channel.sessionId, 'request paid');
        } else if (pendingClose) {
          await this.closeOneOffChannel(channel.sessionId, pendingClose);
        } else if (age > ONE_OFF_CHANNEL_TTL_MS) {
          await this.closeOneOffChannel(channel.sessionId, 'unpaid past TTL');
        } else if (live.requestCount === 0 && age > ONE_OFF_UNCLAIMED_TTL_MS) {
          await this.closeOneOffChannel(channel.sessionId, 'request never started');
        }
      } catch (err) {
        debugWarn(`[SellerPayment] Failed to check one-off channel ${channel.sessionId.slice(0, 18)}...: ${this._formatError(err)}`);
      }
    }
  }

  private _canAcknowledgeRetainedChannel(buyerPeerId: string, channelId: string, disconnectMarker: object | undefined): boolean {
    const session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    return session?.sessionId === channelId
      && this._acceptedCumulative.has(channelId)
      && !this._closingChannels.has(channelId)
      && !this._blockedChannels.has(channelId)
      && this._buyerDisconnectMarkers.get(buyerPeerId) === disconnectMarker;
  }

  private async _validateRetainedChannel(
    buyerPeerId: string,
    channelId: string,
    cumulativeAmount: bigint,
    sellerEvmAddr: string,
    disconnectMarker: object | undefined,
  ): Promise<boolean> {
    if (!this._canAcknowledgeRetainedChannel(buyerPeerId, channelId, disconnectMarker)) return false;
    try {
      const state = classifyOnChainChannel(await this._channelsClient.getSession(channelId));
      return state.exists && state.status === 'active'
        && matchesChannelParties(state.channel, peerIdToAddress(buyerPeerId), sellerEvmAddr)
        && (state.channel.closeRequestedAt === 0n || this._serveWhileClosePending)
        && cumulativeAmount >= state.channel.settled
        && cumulativeAmount <= state.channel.deposit
        && this._canAcknowledgeRetainedChannel(buyerPeerId, channelId, disconnectMarker);
    } catch (err) {
      debugWarn(`[SellerPayment] Retained channel validation failed: ${this._formatError(err)}`);
      return false;
    }
  }

  private _acknowledgeRetainedChannel(
    buyerPeerId: string,
    channelId: string,
    paymentMux: PaymentMux,
    disconnectMarker: object | undefined,
  ): void {
    if (!this._canAcknowledgeRetainedChannel(buyerPeerId, channelId, disconnectMarker)) return;
    this._hydratedChannelIds.delete(channelId);
    this._activeBuyers.add(buyerPeerId);
    paymentMux.sendAuthAck({ channelId });
  }

  /**
   * Retry initial reserves rejected by delegated-account transaction
   * backpressure. BaseEvmClient already assigns distinct nonces across buyers;
   * retries let a rejected submission land as soon as the provider's account
   * queue has room, without holding unrelated buyers until a receipt is mined.
   */
  private async _reserveWithBackpressureRetry(
    buyerPeerId: string,
    channelId: string,
    submit: (beforeSend: () => void) => Promise<string>,
  ): Promise<string> {
    // The guards at the top of the auth handlers can be long past by now: a close or a retry delay came
    // between, and then the reads (nonce, gas, fees) before the transaction is sent.
    const shuttingDown = new Error('the seller is shutting down');
    const refuseIfDraining = (): void => { if (this._draining) throw shuttingDown; };
    for (let attempt = 0; ; attempt += 1) {
      refuseIfDraining();
      try {
        debugLog(
          `[SellerPayment] Reserving channel ${channelId.slice(0, 18)}... on-chain` +
          `${attempt > 0 ? ` (retry ${attempt}/${RESERVE_BACKPRESSURE_RETRY_DELAYS_MS.length})` : ''}`,
        );
        return await submit(refuseIfDraining);
      } catch (err) {
        if (err === shuttingDown) throw err;
        const delayMs = RESERVE_BACKPRESSURE_RETRY_DELAYS_MS[attempt];
        if (!this._isRetryableTxSubmissionFailure(err) || delayMs === undefined) {
          // After the stop only the wait for it failed.
          if (!this._waitingStopped) this._config.onReserveFailed?.({ buyerPeerId, channelId, error: this._formatError(err) });
          throw err;
        }
        debugWarn(
          `[SellerPayment] Reserve hit transaction backpressure for ${channelId.slice(0, 18)}... ` +
          `— retrying in ${delayMs}ms: ${this._formatError(err)}`,
        );
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  private async _retryUntilChannelVisible(
    channelId: string,
    label: string,
    submit: () => Promise<string>,
  ): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await submit();
      } catch (err) {
        const delayMs = CHANNEL_VISIBILITY_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || !this._isChannelNotActiveRevert(err)) throw err;
        debugWarn(`[SellerPayment] ${label} for ${channelId.slice(0, 18)}... does not see the reserve yet — retrying in ${delayMs}ms`);
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Tokens metered on a channel, from the latest accepted SpendingAuth, or
   * from zero on a channel reserved with none yet. A channel with no accepted
   * auth held, or whose counts cannot be read, is not metered (null).
   */
  private _meteredTokensFor(channelId: string): MeteredTokens | null {
    const known = this._meteredTokens.get(channelId);
    if (known !== undefined) return known;
    const accepted = this._latestAuth.get(channelId);
    if (!accepted) return null;
    const metered = accepted.spendingAuthSig ? signedTokens(accepted.metadata) : { input: 0n, output: 0n };
    this._meteredTokens.set(channelId, metered);
    return metered;
  }

  /**
   * Whether a buyer signed no more tokens than this seller served. The stats
   * contract records the signed counts, so a buyer could otherwise inflate
   * them at no cost. Buyers count some usage their own way (a byte estimate
   * when an answer carries no usage figure), so the signed counts may be up to
   * SIGNED_TOKEN_TOLERANCE times what was metered. `readSigned` decodes the
   * auth's counts; a caller checking one auth repeatedly decodes it once.
   */
  private _signedTokensWithinMetered(channelId: string, readSigned: () => MeteredTokens | null): boolean {
    // A colony pool cannot read its sealed answers: the buyer signs each
    // worker's authenticated counts, which the worker tail already checks.
    if (this._channelWorkers.has(channelId)) return true;
    const metered = this._meteredTokensFor(channelId);
    if (!metered || metered.sinceRestart) return true;
    const signed = readSigned();
    if (!signed) return true;
    return signed.input <= metered.input * SIGNED_TOKEN_TOLERANCE
      && signed.output <= metered.output * SIGNED_TOKEN_TOLERANCE;
  }

  /**
   * _signedTokensWithinMetered, once the buyer's requests still being billed
   * are recorded. A buyer that signs far more than was served is reported to
   * `onBuyerFlagged`.
   */
  private async _signedTokensServed(buyerPeerId: string, channelId: string, metadata: string): Promise<boolean> {
    let signed: MeteredTokens | null | undefined;
    const readSigned = () => signed === undefined ? (signed = signedTokens(metadata)) : signed;
    const deadline = Date.now() + SIGNED_TOKENS_WAIT_MS;
    while (!this._signedTokensWithinMetered(channelId, readSigned)) {
      if (!this.hasInFlightRequests(buyerPeerId) || Date.now() >= deadline) {
        const metered = this._meteredTokensFor(channelId);
        const counts = readSigned();
        const gross = (signedCount: bigint, meteredCount: bigint) =>
          signedCount > meteredCount * FLAG_TOKEN_FACTOR && signedCount - meteredCount >= FLAG_TOKEN_FLOOR;
        if (metered && counts && (gross(counts.input, metered.input) || gross(counts.output, metered.output))) {
          this.onBuyerFlagged?.(buyerPeerId, `signed ${counts.input} in / ${counts.output} out tokens; served ${metered.input} / ${metered.output}`);
        }
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, PENDING_TOP_UP_POLL_MS));
    }
    return true;
  }

  /**
   * Whether the payload's metadata hashes to its metadataHash. A payload sent
   * without metadata bytes matches when its hash is the zero metadata's in an
   * accepted version (v5 or v4); those bytes are filled in, so the stored auth
   * settles with exactly what the buyer signed.
   */
  private _metadataMatchesHash(payload: SpendingAuthPayload): boolean {
    try {
      if (!payload.metadata) {
        const zero = zeroMetadataForHash(payload.metadataHash);
        if (zero) payload.metadata = zero;
        return zero !== undefined;
      }
      return keccak256(payload.metadata).toLowerCase() === payload.metadataHash.toLowerCase();
    } catch (err) {
      debugWarn(`[SellerPayment] Invalid metadata payload: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  private _storePendingTopUp(
    channelId: string,
    pending: PendingTopUp,
  ): void {
    const existing = this._pendingTopUp.get(channelId);
    if (!existing || pending.newMaxAmount >= existing.newMaxAmount) {
      this._pendingTopUp.set(channelId, pending);
      this._persistPendingTopUp(channelId, pending);
    }
  }

  /**
   * Keep the buyer's top-up ReserveAuth in the store. Requests admitted while
   * the topUp() mines can take the spend past the on-chain deposit; if the
   * seller stops before it lands, only this signature can still lift the
   * ceiling so the buyer's auths for that work become settleable.
   */
  private _persistPendingTopUp(
    channelId: string,
    pending: PendingTopUp,
  ): void {
    const session = this._channelStore.getChannel(channelId);
    if (!session || BigInt(session.reserveMaxAmount ?? '0') >= pending.newMaxAmount) return;
    session.reserveMaxAmount = pending.newMaxAmount.toString();
    session.latestReserveAuthSig = pending.reserveAuthSig;
    session.latestReserveDeadline = pending.deadline;
    session.updatedAt = Date.now();
    this._channelStore.upsertChannel(session);
  }

  /**
   * Forget the stored top-up once it landed or can no longer land. One stored
   * since for a higher ceiling (`upTo` below it) is kept. A failed submission
   * keeps it: that channel is closed, and if the seller stops first, the next
   * start tries it once more (a timeout may not have been a revert).
   */
  private _clearPersistedTopUp(channelId: string, upTo: bigint): void {
    const session = this._channelStore.getChannel(channelId);
    if (!session?.latestReserveAuthSig || BigInt(session.reserveMaxAmount ?? '0') > upTo) return;
    session.reserveMaxAmount = null;
    session.latestReserveAuthSig = null;
    session.latestReserveDeadline = null;
    // Not buyer activity: `updatedAt` stays, so the channel's idle time is unchanged.
    this._channelStore.upsertChannel(session);
  }

  /**
   * After a restart: re-queue a stored top-up the chain has not applied, so
   * spend served above the deposit before the stop can still be signed for
   * and settled. Anything at or below the on-chain deposit has landed, and an
   * expired one would only revert: both are forgotten. A landed one raised the
   * on-chain deadline with the deposit, so both are stored.
   */
  private _restorePendingTopUp(channel: StoredChannel, onChainDeposit: bigint, onChainDeadline: number): void {
    const channelId = channel.sessionId;
    this._syncReserveWithChain(channelId, onChainDeposit, onChainDeadline);
    if (!channel.latestReserveAuthSig) return;
    const newMaxAmount = BigInt(channel.reserveMaxAmount ?? '0');
    const deadline = channel.latestReserveDeadline ?? 0;
    if (newMaxAmount <= onChainDeposit || deadline <= Math.floor(Date.now() / 1000)) {
      this._clearPersistedTopUp(channelId, newMaxAmount);
      return;
    }
    // The buyer may have sent it again meanwhile: one queued or being submitted is not queued twice.
    if (this._topUpsRunning.has(channelId) || (this._pendingTopUp.get(channelId)?.newMaxAmount ?? 0n) >= newMaxAmount) return;
    this._pendingTopUp.set(channelId, { newMaxAmount, deadline, reserveAuthSig: channel.latestReserveAuthSig });
    debugLog(`[SellerPayment] Restored pending topUp: channel=${channelId.slice(0, 18)}... deposit=${onChainDeposit} newMax=${newMaxAmount}`);
    this._scheduleTopUp(channel.peerId, channelId);
  }

  /**
   * Resolves once no background topUp() is running, or after `timeoutMs`:
   * a stop waits briefly so one being mined can land before the process exits.
   * One that does not is kept in the store and resubmitted on the next start.
   */
  async waitForRunningTopUps(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const results = await Promise.all(
      [...this._topUpsRunning.keys()].map((channelId) => this.waitForTopUp(channelId, Math.max(0, deadline - Date.now()))),
    );
    return results.every(Boolean);
  }

  /**
   * For shutdown, before the channel store closes: resolves once the one-off
   * channels being closed at zero are closed, or after `timeoutMs`. The buyer
   * got nothing for those and counts them as ended. Closes that pay this seller
   * are not waited for.
   */
  async waitForUnusedOneOffCloses(timeoutMs: number): Promise<boolean> {
    return withTimeout(Promise.allSettled(this._unusedOneOffCloses).then(() => true), timeoutMs, 'not in time').catch(() => false);
  }

  private _formatError(err: unknown): string {
    const text = this._flattenErrorText(err);
    return formatRpcErrorForLog(text || String(err));
  }

  private _classifyTopUpFailure(err: unknown): TopUpFailureKind {
    const text = this._flattenErrorText(err).toLowerCase();
    if (text.includes('topupthresholdnotmet') || text.includes(TOP_UP_THRESHOLD_NOT_MET_SELECTOR)) {
      return 'retryable-threshold';
    }
    if (this._isRetryableTxSubmissionFailure(text)) {
      return 'retryable-tx-backpressure';
    }
    if (text.includes('insufficientbalance') || text.includes(INSUFFICIENT_BALANCE_SELECTOR)) {
      return 'insufficient-balance';
    }
    return 'non-retryable';
  }

  /** A `ChannelNotActive()` revert, by name or, when ethers could not decode it, by selector. */
  private _isChannelNotActiveRevert(err: unknown): boolean {
    const text = this._flattenErrorText(err);
    return text.includes('ChannelNotActive') || text.includes(CHANNEL_NOT_ACTIVE_SELECTOR);
  }

  /** A `CloseAlreadyRequested()` revert, by name or, when ethers could not decode it, by selector. */
  private _isCloseAlreadyRequestedRevert(err: unknown): boolean {
    const text = this._flattenErrorText(err);
    return text.includes('CloseAlreadyRequested') || text.includes(CLOSE_ALREADY_REQUESTED_SELECTOR);
  }

  /** A sent transaction that changed nothing: it reverted, or the node did not take it. */
  private _isRefusedTx(err: unknown): boolean {
    const code = (err as { code?: unknown } | null)?.code;
    return code === 'CALL_EXCEPTION' || code === 'INSUFFICIENT_FUNDS' || this._isRetryableTxSubmissionFailure(err);
  }

  /** Why a close that counts as no failed attempt did not go through, for its log line. */
  private _retryableCloseReason(error: unknown): string {
    return error instanceof ChannelsDomainUnresolvedError
      ? 'is waiting for the channels contract probe'
      : 'hit transaction backpressure';
  }

  /** A submission that failed for a transient reason and counts as no failed attempt. */
  private _isRetryableTxSubmissionFailure(errOrText: unknown): boolean {
    if (errOrText instanceof ChannelsDomainUnresolvedError) return true;
    const text = typeof errOrText === 'string'
      ? errOrText.toLowerCase()
      : this._flattenErrorText(errOrText).toLowerCase();
    return text.includes(IN_FLIGHT_TX_LIMIT_PHRASE);
  }

  private _flattenErrorText(value: unknown, seen = new Set<object>(), depth = 0): string {
    if (value == null || depth > 5) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value !== 'object') return '';
    if (seen.has(value)) return '';
    seen.add(value);

    const parts: string[] = [];
    if (value instanceof Error) {
      parts.push(value.name, value.message);
      if ('cause' in value) {
        parts.push(this._flattenErrorText((value as { cause?: unknown }).cause, seen, depth + 1));
      }
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === 'stack') continue;
      const nested = (value as Record<string, unknown>)[key];
      parts.push(key);
      parts.push(this._flattenErrorText(nested, seen, depth + 1));
    }
    return parts.filter(Boolean).join(' ');
  }

  private async _settleLatestAuth(
    channelId: string,
    reason: string,
    { respectMinSettleDelta = true, onChainSettled }: { respectMinSettleDelta?: boolean; onChainSettled?: bigint } = {},
  ): Promise<void> {
    const repair = this._restoreSignedMetadataIfMissing(channelId);
    if (repair && !(await repair)) {
      debugLog(`[SellerPayment] Deferring settle after ${reason}: channel=${channelId.slice(0, 18)}... its auth's signed metadata waits for the channels contract probe`);
      return;
    }
    const { amount, metadata, sig } = this._getSettleParams(channelId);
    if (amount <= 0n || sig === '0x') {
      debugLog(`[SellerPayment] Skipping settle after ${reason}: channel=${channelId.slice(0, 18)}... no signed spend`);
      return;
    }

    let delta: bigint | null = null;
    if (respectMinSettleDelta) {
      // Skip the getSession RPC entirely when our local cumulative hasn't
      // moved since we last settled this channel — the contract would revert
      // with InvalidAmount (strict `>` check) and we'd waste an RPC round-trip.
      const lastSettled = this._lastSettledCumulative.get(channelId);
      if (lastSettled !== undefined && amount <= lastSettled) {
        debugLog(`[SellerPayment] Skip settle ${channelId.slice(0, 18)}... — cumulative unchanged since last settle (${amount})`);
        return;
      }

      // Cache miss (e.g. after restart) or local cumulative has advanced —
      // confirm against on-chain state in case another process settled.
      if (onChainSettled === undefined) {
        try {
          onChainSettled = (await this._channelsClient.getSession(channelId)).settled;
        } catch (err) {
          debugWarn(`[SellerPayment] getSession failed for ${channelId.slice(0, 18)}...: ${this._formatError(err)} — attempting settle anyway`);
          onChainSettled = 0n;
        }
      }
      delta = amount - onChainSettled;
      if (delta <= 0n) {
        // Resync the cache so we stop hitting the RPC on every idle tick.
        this._lastSettledCumulative.set(channelId, onChainSettled);
        debugLog(`[SellerPayment] Skip settle ${channelId.slice(0, 18)}... — already settled on-chain (local=${amount}, onChain=${onChainSettled})`);
        return;
      }
      if (delta < this._minSettleDelta) {
        // Mark this cumulative as a no-op so the next tick short-circuits
        // without re-querying getSession until amount actually advances.
        this._lastSettledCumulative.set(channelId, amount);
        debugLog(`[SellerPayment] Skip settle ${channelId.slice(0, 18)}... — delta=${delta} below minSettleDelta=${this._minSettleDelta}`);
        return;
      }
    }

    const deltaText = delta === null ? '' : ` delta=${delta}`;
    debugLog(`[SellerPayment] Settling channel ${channelId.slice(0, 18)}... cumulative=${amount}${deltaText} (${reason})`);
    try {
      await this._channelsClient.settle(this._signer, channelId, amount, metadata, sig);
      this._lastSettledCumulative.set(channelId, amount);
      debugLog(`[SellerPayment] Settled channel ${channelId.slice(0, 18)}... — channel remains open`);
    } catch (err) {
      debugWarn(`[SellerPayment] Failed to settle channel after ${reason}: ${this._formatError(err)}`);
    }
  }

  /** Idle settle, asked for by the session tracker's timer and by the stored-channel check, which passes the settled amount it just read. */
  private async _settleIdleChannel(channelId: string, onChainSettled?: bigint): Promise<void> {
    if (this._idleSettles.has(channelId)) return;
    if (Date.now() - (this._idleSettleAttemptAt.get(channelId) ?? 0) < this._settlementIdleMs) return;
    this._idleSettles.add(channelId);
    this._idleSettleAttemptAt.set(channelId, Date.now());
    try {
      await this._settleLatestAuth(channelId, 'idle settle', { respectMinSettleDelta: true, onChainSettled });
    } finally {
      this._idleSettles.delete(channelId);
    }
  }

  /**
   * Submit the channel's pending topUp in the background, one at a time per
   * channel, and only once the authorized amount reaches the contract's
   * settled threshold: anything earlier reverts TopUpThresholdNotMet after a
   * full chain round trip. A request made while one is running is picked up
   * when it finishes.
   */
  private _scheduleTopUp(buyerPeerId: string, channelId: string): void {
    if (this._topUpsRunning.has(channelId)) {
      this._topUpsWanted.add(channelId);
      return;
    }
    // Starts after it is registered below, so every exit path finds itself there.
    const run: Promise<void> = Promise.resolve().then(async () => {
      try {
        for (;;) {
          this._topUpsWanted.delete(channelId);
          const pending = this._pendingTopUp.get(channelId);
          if (!pending) break;
          // A replay of a top-up that already landed: the contract would
          // reject it (TopUpAmountTooLow) and that would close the channel.
          if (pending.newMaxAmount <= (this._reserveMax.get(channelId) ?? 0n)) {
            this._pendingTopUp.delete(channelId);
            break;
          }
          if (!await this._topUpEligible(channelId, this._getSettleParams(channelId).amount)) {
            // A higher auth may have arrived during the threshold read.
            if (this._topUpsWanted.has(channelId)) continue;
            break;
          }
          // Submit what is pending now: a higher ReserveAuth may have replaced
          // it during the read, and settle with the latest authorization.
          const repair = this._restoreSignedMetadataIfMissing(channelId);
          if (repair && !(await repair)) {
            // Submitted once the domain the auth was signed in is known: the periodic check retries it.
            debugLog(`[SellerPayment] Deferring topUp: channel=${channelId.slice(0, 18)}... its auth's signed metadata waits for the channels contract probe`);
            this._topUpsAwaitingMetadata.add(channelId);
            break;
          }
          // Submitted or dropped from here on: no longer waiting for the metadata.
          this._topUpsAwaitingMetadata.delete(channelId);
          const latest = this._pendingTopUp.get(channelId);
          if (!latest) break;
          // Its ReserveAuth may have expired while it waited (a probe outage):
          // topUp() would revert ChannelExpired, a permanent failure that
          // closes the channel. Forget it instead; the channel goes on at its
          // current deposit, and a newer stored top-up stays.
          if (latest.deadline <= Math.floor(Date.now() / 1000)) {
            debugWarn(`[SellerPayment] Dropping expired topUp: channel=${channelId.slice(0, 18)}... newMax=${latest.newMaxAmount} deadline=${latest.deadline}`);
            this._pendingTopUp.delete(channelId);
            if (this._channelStore.getChannel(channelId)?.latestReserveAuthSig === latest.reserveAuthSig) {
              this._clearPersistedTopUp(channelId, latest.newMaxAmount);
            }
            break;
          }
          const { amount, metadata, sig } = this._getSettleParams(channelId);
          this._topUpInFlight.set(channelId, latest.newMaxAmount);
          let outcome: Awaited<ReturnType<SellerPaymentManager['_retryPendingTopUp']>>;
          try {
            outcome = await this._retryPendingTopUp(buyerPeerId, channelId, latest, amount, metadata, sig);
          } finally {
            this._topUpInFlight.delete(channelId);
          }
          if (outcome === 'permanent-failure') break;
          if (outcome === 'succeeded') this._promptCatchUpAfterTopUp(buyerPeerId, channelId);
          // After a success, a higher top-up queued meanwhile goes next; after
          // a retryable failure, only a newer request retries it.
          if (outcome === 'succeeded' ? !this._pendingTopUp.has(channelId) : !this._topUpsWanted.has(channelId)) break;
        }
      } catch (err) {
        debugWarn(`[SellerPayment] Background topUp failed: channel=${channelId.slice(0, 18)}... error=${this._formatError(err)}`);
      } finally {
        if (this._topUpsRunning.get(channelId) === run) this._topUpsRunning.delete(channelId);
        this._topUpsWanted.delete(channelId);
      }
    });
    this._topUpsRunning.set(channelId, run);
  }

  /**
   * After a top-up lands, ask the buyer to sign any spend above what it has
   * signed. While the top-up was pending the buyer signed only up to the
   * confirmed deposit, and it can't see the top-up land: without this prompt
   * the rest stays unsigned until the next request, or the close, asks.
   */
  private _promptCatchUpAfterTopUp(buyerPeerId: string, channelId: string): void {
    const paymentMux = this._paymentMuxFor?.(buyerPeerId);
    if (!paymentMux || this._connectionsClosed) return;
    const spent = this._spent.get(channelId) ?? 0n;
    const accepted = this._acceptedCumulative.get(channelId) ?? 0n;
    if (spent <= accepted || spent > (this._reserveMax.get(channelId) ?? 0n)) return;
    try {
      paymentMux.sendNeedAuth({
        channelId,
        requiredCumulativeAmount: spent.toString(),
        currentAcceptedCumulative: accepted.toString(),
        deposit: this.getReserveMax(channelId).toString(),
      });
      debugLog(`[SellerPayment] Asked for the catch-up auth after topUp: channel=${channelId.slice(0, 18)}... spent=${spent} accepted=${accepted}`);
    } catch (err) {
      debugWarn(`[SellerPayment] Failed to send catch-up NeedAuth after topUp: ${this._formatError(err)}`);
    }
  }

  /**
   * Resolves once no background topUp() is running for the channel: false if
   * one still is at the timeout. With `covering`, an amount above the current
   * ceiling, it also waits briefly for a pending top-up that covers it to
   * start: one landing can let in the auths that make the next one eligible.
   */
  async waitForTopUp(channelId: string, timeoutMs = Infinity, covering?: bigint): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const run = this._topUpsRunning.get(channelId);
      if (run) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<void>((resolve) => {
          if (Number.isFinite(remaining)) timer = setTimeout(resolve, remaining);
        });
        try {
          await Promise.race([run, timedOut]);
        } finally {
          clearTimeout(timer);
        }
        continue;
      }
      if (covering == null) return true;
      const startBy = Math.min(deadline, Date.now() + PENDING_TOP_UP_START_MS);
      while (!this._topUpsRunning.has(channelId) && this.isTopUpPendingFor(channelId, covering) && Date.now() < startBy) {
        await new Promise((resolve) => setTimeout(resolve, PENDING_TOP_UP_POLL_MS));
      }
      if (!this._topUpsRunning.has(channelId)) return true;
    }
  }

  /** Whether `amount` is above the channel's ceiling and a pending top-up would cover it. */
  isTopUpPendingFor(channelId: string, amount: bigint): boolean {
    const pending = this._pendingTopUp.get(channelId);
    return pending != null && amount > (this._reserveMax.get(channelId) ?? 0n) && amount <= pending.newMaxAmount;
  }

  /** Whether a background topUp() is being submitted for the channel now. */
  isTopUpRunning(channelId: string): boolean {
    return this._topUpsRunning.has(channelId);
  }

  /**
   * Whether the 402 for a channel past its deposit should ask for the deposit
   * instead of answering exhausted, for a while after a restart.
   *
   * The stored top-up can be past use: mined just before the seller stopped,
   * or expired while it was down. The buyer still holds its next top-up and
   * its latest authorization, and sends both again on an ordinary 402, but
   * gives the channel up on an exhausted one. What is accepted can be too low
   * for a topUp(): a buyer that signed past the deposit and is asked for it
   * again answers with a close capped there, the one authorization that can
   * settle (handleCloseChannelRequest).
   */
  askAfterRestart(channelId: string): boolean {
    if (this._restartAsks.get(channelId) === null) this._restartAsks.set(channelId, Date.now() + RESTART_CATCH_UP_WINDOW_MS);
    return this._restartAskLeftMs(channelId) > 0;
  }

  /** How long the buyer still has to answer (askAfterRestart): 0 when it was not asked, or its time is over. */
  private _restartAskLeftMs(channelId: string): number {
    return Math.max(0, (this._restartAsks.get(channelId) ?? 0) - Date.now());
  }

  /** Whether the buyer's time to answer is over and the channel is due for close. */
  private _restartAskOver(channelId: string): boolean {
    return this._restartAsks.get(channelId) != null && this._restartAskLeftMs(channelId) === 0;
  }

  /** The buyer asked to close on chain, so no top-up can land: the channel is due for close until one succeeds. */
  private _endRestartAsk(channelId: string): void {
    // A top-up that landed during the close after the ask has removed the mark: that close must not stop now.
    if (this._restartAsks.has(channelId) || this._restartCloses.has(channelId)) this._restartAsks.set(channelId, 0);
  }

  /** Whether topUp() settling `settleAmount` would pass the contract's settled threshold. */
  private async _topUpEligible(channelId: string, settleAmount: bigint): Promise<boolean> {
    const deposit = this._reserveMax.get(channelId) ?? 0n;
    if (deposit <= 0n) return true;
    const thresholdBps = await this._topUpThresholdBps();
    return settleAmount * 10_000n >= deposit * thresholdBps;
  }

  private _topUpThresholdBps(): Promise<bigint> {
    this._topUpThreshold ??= this._channelsClient.getTopUpSettledThresholdBps()
      .then((bps) => (bps > 0n && bps <= 10_000n ? bps : DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS))
      .catch((err) => {
        debugWarn(`[SellerPayment] Failed to read the top-up threshold; using ${DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS}: ${this._formatError(err)}`);
        this._topUpThreshold = null;
        return DEFAULT_TOP_UP_SETTLED_THRESHOLD_BPS;
      });
    return this._topUpThreshold;
  }

  private async _retryPendingTopUp(
    buyerPeerId: string,
    channelId: string,
    pendingTopUp: PendingTopUp,
    settleAmount: bigint,
    settleMetadata: string,
    settleSig: string,
  ): Promise<'succeeded' | 'retryable-failure' | 'permanent-failure'> {
    // A higher ReserveAuth queued meanwhile stays pending for the next round.
    if (this._pendingTopUp.get(channelId) === pendingTopUp) this._pendingTopUp.delete(channelId);
    debugLog(`[SellerPayment] Retrying deferred topUp: channel=${channelId.slice(0, 18)}... settling=${settleAmount} newMax=${pendingTopUp.newMaxAmount}`);
    try {
      await this._channelsClient.topUp(
        this._signer,
        channelId,
        settleAmount,
        settleMetadata,
        settleSig,
        pendingTopUp.newMaxAmount,
        BigInt(pendingTopUp.deadline),
        pendingTopUp.reserveAuthSig,
      );
      this._finishLandedTopUp(channelId, pendingTopUp.newMaxAmount, pendingTopUp.newMaxAmount, pendingTopUp.deadline, settleAmount);
      debugLog(`[SellerPayment] Deferred topUp succeeded: channel=${channelId.slice(0, 18)}... new ceiling=${pendingTopUp.newMaxAmount}`);
      return 'succeeded';
    } catch (retryErr) {
      const failureKind = this._classifyTopUpFailure(retryErr);
      if (failureKind === 'retryable-threshold' || failureKind === 'retryable-tx-backpressure') {
        const reason = failureKind === 'retryable-threshold' ? 'threshold not met' : 'transaction backpressure';
        debugWarn(
          `[SellerPayment] Deferred topUp ${reason}: channel=${channelId.slice(0, 18)}... ` +
          `error=${this._formatError(retryErr)} — keeping pending`,
        );
        this._storePendingTopUp(channelId, pendingTopUp);
        return 'retryable-failure';
      }
      // A write reported as failed may have landed: the wait can call a mined tx dropped or
      // replaced, and a resubmission after a restart reverts once the first submission landed.
      // A channel the contract calls not active is never adopted, nor one it says the buyer asked
      // to close (unless the seller serves while a close is pending): those reverts block at once,
      // since a lagging read could still show the channel before the close.
      // The channel can end during topUp() or the reads (closed when its buyer disconnected, say):
      // then nothing is left to adopt or close, and an ended channel is not read at all.
      const stillActive = () => this.getChannelByPeer(buyerPeerId)?.sessionId === channelId;
      const closeRequested = !this._serveWhileClosePending && this._isCloseAlreadyRequestedRevert(retryErr);
      if (failureKind === 'non-retryable' && !this._isChannelNotActiveRevert(retryErr) && !closeRequested) {
        const landed = stillActive() ? await this._landedTopUpChannel(channelId, pendingTopUp.newMaxAmount) : null;
        if (!stillActive()) {
          debugLog(`[SellerPayment] Failed topUp's channel ended meanwhile: channel=${channelId.slice(0, 18)}...`);
          return 'permanent-failure';
        }
        if (landed) {
          const current = this.getReserveMax(channelId);
          const ceiling = landed.deposit > current ? landed.deposit : current;
          this._finishLandedTopUp(channelId, pendingTopUp.newMaxAmount, ceiling, Number(landed.deadline), landed.settled);
          debugWarn(
            `[SellerPayment] Deferred topUp reported failed but landed on chain: channel=${channelId.slice(0, 18)}... ` +
            `new ceiling=${ceiling} error=${this._formatError(retryErr)}`,
          );
          return 'succeeded';
        }
      }

      debugWarn(
        `[SellerPayment] Deferred topUp failed permanently: channel=${channelId.slice(0, 18)}... ` +
        `kind=${failureKind} error=${this._formatError(retryErr)} — closing latest auth and dropping pending topUp`,
      );
      // Stop admitting work at once, but close only after the requests already
      // running on this channel have recorded their spend and been signed for.
      this._blockedChannels.add(channelId);
      if (stillActive()) {
        await this.closeSessionWhenIdle(buyerPeerId);
      }
      return 'permanent-failure';
    }
  }

  private async _recoverOnChainSession(
    buyerPeerId: string,
    buyerEvmAddr: string,
    payload: SpendingAuthPayload,
    cumulativeAmount: bigint,
    paymentMux: PaymentMux,
    addresses: PaymentAddresses,
  ): Promise<boolean> {
    const { seller: sellerEvmAddr, channels: channelsAddress, domain: channelsDomain } = addresses;
    const channelId = payload.channelId;
    const onChainState = classifyOnChainChannel(await this._channelsClient.getSession(channelId));

    if (!onChainState.exists || onChainState.status !== 'active') return false;
    if (!matchesChannelParties(onChainState.channel, buyerEvmAddr, sellerEvmAddr)) return false;
    // Checked again after the read: the buyer may have opened it for a video meanwhile.
    if (this._channelStore.getChannelIgnoringCase(channelId)?.channelKind === CHANNEL_KIND.ONE_OFF) return false;
    const onChain = onChainState.channel;

    // Active status hides a running withdraw timer that may already have matured.
    if (this._mustStopServingForPendingClose(onChain)) {
      debugWarn(
        `[SellerPayment] Refusing to recover channel ${channelId.slice(0, 18)}... — ` +
        `buyer requested close on-chain at ${onChain.closeRequestedAt}; funds served against it ` +
        `may be unrecoverable. Set serveWhileClosePending to accept this risk.`,
      );
      return false;
    }

    const metadataMsg = {
      channelId,
      cumulativeAmount,
      metadataHash: payload.metadataHash,
    };
    const metadataRecovered = recoverContractSigner(channelsDomain, SPENDING_AUTH_TYPES, metadataMsg, payload.spendingAuthSig);
    if (metadataRecovered?.toLowerCase() !== buyerEvmAddr.toLowerCase()) {
      debugWarn(`[SellerPayment] Invalid recovered SpendingAuth during channel recovery: recovered=${metadataRecovered} expected=${buyerEvmAddr}`);
      return false;
    }

    if (cumulativeAmount < onChain.settled) {
      debugWarn(
        `[SellerPayment] Rejecting recovered SpendingAuth below on-chain settled amount: ` +
        `cumulative=${cumulativeAmount} settled=${onChain.settled} channel=${channelId.slice(0, 18)}...`,
      );
      return false;
    }

    const now = Date.now();
    const session: StoredChannel = {
      sessionId: channelId,
      peerId: buyerPeerId,
      role: CHANNEL_ROLE.SELLER,
      sellerEvmAddr,
      channelsAddress,
      buyerEvmAddr,
      nonce: 0,
      authMax: payload.cumulativeAmount,
      previousConsumption: onChain.deposit.toString(),
      deadline: Number(onChain.deadline),
      previousSessionId: '',
      tokensDelivered: onChain.settled.toString(),
      requestCount: 0,
      reservedAt: now,
      settledAt: null,
      settledAmount: onChain.settled > 0n ? onChain.settled.toString() : null,
      status: CHANNEL_STATUS.ACTIVE,
      latestBuyerSig: payload.spendingAuthSig,
      latestSpendingAuthSig: payload.spendingAuthSig,
      latestMetadata: payload.metadata,
      createdAt: now,
      updatedAt: now,
    };
    // No auth of it is held here: its tail may credit only workers recorded serving it, and must fit the amount.
    const tailProblem = workerTailProblem(payload.metadata || '0x', cumulativeAmount, null, new Set(this._channelStore.getChannelWorkers(channelId)));
    if (tailProblem) {
      debugWarn(`[SellerPayment] Not recovering channel ${channelId.slice(0, 18)}... with this auth: ${tailProblem}`);
      return false;
    }
    this._loadChannelWorkers(channelId);
    this._activateSession(
      session,
      buyerPeerId,
      cumulativeAmount,
      onChain.deposit,
      onChain.settled,
      {
        spendingAuthSig: payload.spendingAuthSig,
        cumulativeAmount,
        metadataHash: payload.metadataHash,
        metadata: payload.metadata,
      },
    );

    paymentMux.sendAuthAck({ channelId });
    debugLog(`[SellerPayment] Recovered active on-chain channel ${channelId.slice(0, 18)}... for buyer ${buyerPeerId.slice(0, 12)}...`);
    return true;
  }

  private _activateSession(
    session: StoredChannel,
    buyerPeerId: string,
    cumulativeAmount: bigint,
    reserveMaxAmount: bigint,
    spent: bigint,
    latestAuth: LatestAuth,
  ): void {
    // The chain opened this id for the session, so a video asked for under it, by any buyer, never opened.
    // Its row goes first: the upsert would keep that row's buyer.
    const unopened = this._channelStore.getChannelIgnoringCase(session.sessionId);
    if (unopened?.channelKind === CHANNEL_KIND.ONE_OFF) {
      this._oneOffChannelIds.delete(unopened.sessionId);
      this._channelStore.deleteChannel(unopened.sessionId);
    }
    this._channelStore.upsertChannel(session);
    this._hydratedChannelIds.delete(session.sessionId);
    this._acceptedCumulative.set(session.sessionId, cumulativeAmount);
    this._reserveMax.set(session.sessionId, reserveMaxAmount);
    this._spent.set(session.sessionId, spent);
    this._latestAuth.set(session.sessionId, latestAuth);
    this._activeBuyers.add(buyerPeerId);
  }

  // ── Spend tracking ──────────────────────────────────────────

  /**
   * A stopping node closed every connection: a request that finishes after
   * this cannot deliver its response, so its cost is not billed. Without it, a
   * stop that waits (for a top-up being mined) bills in-flight work the buyer
   * never received, and after the restart demands it before serving anything.
   */
  markConnectionsClosed(): void {
    this._connectionsClosed = true;
  }

  get connectionsClosed(): boolean {
    return this._connectionsClosed;
  }

  /**
   * Record USDC consumption after serving a request. `usage`: the token counts
   * the buyer signs for the answer, which later SpendingAuths are checked
   * against. A charge recorded without them leaves the channel's token counts
   * unmetered, and so unchecked.
   */
  recordSpend(sessionId: string, costUsdc: bigint, usage?: { inputTokens: number; outputTokens: number }): void {
    if (this._connectionsClosed) {
      debugLog(`[SellerPayment] recordSpend skipped after connections closed: channel=${sessionId.slice(0, 18)}... cost=${costUsdc}`);
      return;
    }
    const current = this._spent.get(sessionId);
    if (current === undefined) {
      debugWarn(`[SellerPayment] recordSpend: unknown channelId ${sessionId.slice(0, 18)}...`);
      return;
    }

    const newSpent = current + costUsdc;
    this._spent.set(sessionId, newSpent);
    if (!usage && costUsdc > 0n) this._meteredTokens.set(sessionId, null);
    const metered = usage ? this._meteredTokensFor(sessionId) : null;
    if (usage && metered) {
      this._meteredTokens.set(sessionId, {
        ...metered,
        input: metered.input + BigInt(usage.inputTokens),
        output: metered.output + BigInt(usage.outputTokens),
      });
    }

    // Persist spent amount to ChannelStore (using tokensDelivered field). Keep
    // the request count: it marks a one-off channel's create as started.
    const requestCount = this._channelStore.getChannel(sessionId)?.requestCount ?? 0;
    this._channelStore.updateTokensDelivered(sessionId, newSpent.toString(), requestCount);
  }

  // ── Settlement ──────────────────────────────────────────────

  /**
   * The metadata a stored channel's latest SpendingAuth was signed over. Auths
   * accepted without metadata bytes before the seller filled them in were stored
   * without them; their signature names the zero metadata of the buyer's version
   * (v5 or v4), found as the hash the signature recovers to the buyer with.
   * Null while the channels contract is unprobed: the domain to check is unknown.
   */
  private async _storedAuthMetadata(channel: StoredChannel): Promise<string | null> {
    if (channel.latestMetadata) return channel.latestMetadata;
    const sig = channel.latestSpendingAuthSig;
    if (sig) {
      const addresses = await this._paymentAddresses();
      if (!addresses) return null;
      for (const metadataHash of ZERO_METADATA_HASHES) {
        try {
          const signer = verifyTypedData(addresses.domain, SPENDING_AUTH_TYPES, {
            channelId: channel.sessionId,
            cumulativeAmount: BigInt(channel.authMax || '0'),
            metadataHash,
          }, sig);
          if (signer.toLowerCase() === channel.buyerEvmAddr.toLowerCase()) return zeroMetadataForHash(metadataHash)!;
        } catch {
          // Not a SpendingAuth signature: nothing to restore.
        }
      }
    }
    return encodeMetadata(ZERO_METADATA);
  }

  /** Fills in, at startup, the metadata of hydrated auths stored without it. */
  private async _restoreSignedZeroMetadata(): Promise<void> {
    const channels = [
      ...this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER),
      ...this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER, CHANNEL_KIND.ONE_OFF),
    ];
    for (const channel of channels) {
      await this._restoreSignedMetadataIfMissing(channel.sessionId);
    }
  }

  /**
   * Restore the metadata of a channel's latest auth when it was stored without
   * the bytes it was signed over: until then the auth cannot be submitted, as
   * the contract checks the signature over the bytes sent with it. Undefined
   * when nothing is missing, without awaiting anything, so a caller keeps its
   * synchronous run to the submission; otherwise resolves false while the
   * channels contract is unprobed (the caller defers and retries on a later
   * pass), true once restored. Callers use it as
   * `const repair = ...; if (repair && !(await repair)) defer`.
   */
  private _restoreSignedMetadataIfMissing(channelId: string): Promise<boolean> | undefined {
    const auth = this._authMissingMetadata(channelId);
    return auth ? this._restoreSignedMetadata(channelId, auth) : undefined;
  }

  /** The channel's latest auth when it is signed but kept without the metadata bytes it was signed over. */
  private _authMissingMetadata(channelId: string): LatestAuth | undefined {
    const auth = this._latestAuth.get(channelId);
    return auth && auth.spendingAuthSig.length > 0 && !auth.metadata ? auth : undefined;
  }

  /**
   * Restore the metadata of `auth`, the channel's latest auth, stored without
   * it (see `_storedAuthMetadata`). False while the channels contract is
   * unprobed: the domain to find them in is unknown, so the auth stays
   * unsubmittable and startup's repair is retried before each settle, top-up
   * or close.
   */
  private async _restoreSignedMetadata(channelId: string, auth: LatestAuth): Promise<boolean> {
    const channel = this._channelStore.getChannel(channelId);
    if (!channel || channel.latestSpendingAuthSig !== auth.spendingAuthSig) return true;
    const metadata = await this._storedAuthMetadata(channel);
    if (metadata === null) return false;
    // A newer auth may have replaced this one meanwhile; it carries its own.
    if (this._latestAuth.get(channelId) !== auth || auth.metadata) return true;
    auth.metadata = metadata;
    const stored = this._channelStore.getChannel(channelId);
    if (stored && stored.latestSpendingAuthSig === auth.spendingAuthSig) {
      // Not buyer activity: `updatedAt` stays, so the channel's idle time is unchanged.
      this._channelStore.upsertChannel({ ...stored, latestMetadata: metadata });
    }
    return true;
  }

  /** Get the latest SpendingAuth params for a channel, or zero-auth if none exists. */
  private _getSettleParams(channelId: string): { amount: bigint; metadata: string; sig: string } {
    const latestAuth = this._latestAuth.get(channelId);
    if (latestAuth && latestAuth.spendingAuthSig.length > 0) {
      return {
        amount: latestAuth.cumulativeAmount,
        metadata: latestAuth.metadata || encodeMetadata(ZERO_METADATA),
        sig: latestAuth.spendingAuthSig,
      };
    }
    return { amount: 0n, metadata: encodeMetadata(ZERO_METADATA), sig: '0x' };
  }

  /**
   * Settle or close a session's payment channel on-chain.
   *
   * - settleOnly=false (default): calls close() — charges buyer, credits seller, ends channel.
   * - settleOnly=true: calls settle() — charges buyer, credits seller, keeps channel open
   *   for future requests. No cleanup is performed so the session can resume.
   * - onlyIfIdle: does nothing while a request is being served, which means the
   *   channel is not idle. Finishing that request re-arms the idle timers. Nor
   *   while a buyer asked after a restart may still answer (askAfterRestart).
   */
  async settleSession(buyerPeerId: string, { cleanupOnFailure = false, settleOnly = false, onlyIfIdle = false } = {}): Promise<void> {
    if (onlyIfIdle && this.hasInFlightRequests(buyerPeerId)) return;
    const session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    if (!session) {
      debugWarn(`[SellerPayment] settleSession: no active session for buyer ${buyerPeerId.slice(0, 12)}...`);
      return;
    }

    const channelId = session.sessionId;
    if (onlyIfIdle && this._restartAskLeftMs(channelId) > 0) return;
    const accepted = this._acceptedCumulative.get(channelId) ?? 0n;

    if (accepted === 0n) {
      if (settleOnly) return;
      // A channel with nothing signed stays open for the timeout checker: it keeps
      // its spend, so a buyer that comes back still owes what it was served.
      debugLog(`[SellerPayment] Zero-cumulative channel ${channelId.slice(0, 18)}... — deferring to timeout checker`);
      this._deactivateBuyerForChannel(buyerPeerId, channelId);
      return;
    }

    if (settleOnly) {
      await this._settleIdleChannel(channelId);
      return;
    }

    const repair = this._restoreSignedMetadataIfMissing(channelId);
    if (repair) {
      if (!(await repair)) {
        // Not a failed attempt: closed on a later pass, once the domain its
        // auth was signed in is known.
        debugWarn(`[SellerPayment] Deferring close of ${channelId.slice(0, 18)}...: its auth's signed metadata waits for the channels contract probe`);
        if (cleanupOnFailure) this._deactivateBuyerForChannel(buyerPeerId, channelId);
        return;
      }
      if (this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER)?.sessionId !== channelId) return;
    }
    const { amount, metadata, sig } = this._getSettleParams(channelId);

    const retries = this._closeRetryCount.get(channelId) ?? 0;
    if (retries >= SellerPaymentManager.MAX_CLOSE_RETRIES) {
      debugWarn(`[SellerPayment] close() failed ${retries} times for ${channelId.slice(0, 18)}... — falling back to timeout path`);
      this._channelStore.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
    } else {
      // Auths parked behind a mining top-up are part of what the buyer
      // signed: close only once they are judged (_closeAfterParkedAuths).
      const hasParkedAuths = this._overCeilingAuths.has(channelId);
      if (!hasParkedAuths) {
        debugLog(`[SellerPayment] Closing channel ${channelId.slice(0, 18)}... cumulative=${amount} (attempt ${retries + 1}/${SellerPaymentManager.MAX_CLOSE_RETRIES})`);
      }
      const closeResult = await (hasParkedAuths
        ? this._registerClose(channelId, () => this._closeAfterParkedAuths(channelId, retries))
        : this._submitClose(
          channelId,
          amount,
          () => this._channelsClient.close(this._signer, channelId, amount, metadata, sig),
        ));
      if (closeResult.closed) {
        this._recordClosed(channelId, closeResult.amount);
        this._closeRetryCount.delete(channelId);
      } else {
        if (this._isRetryableTxSubmissionFailure(closeResult.error)) {
          debugWarn(
            `[SellerPayment] Close ${this._retryableCloseReason(closeResult.error)} for ${channelId.slice(0, 18)}... ` +
            `— keeping channel state for retry: ${this._formatError(closeResult.error)}`,
          );
          if (cleanupOnFailure) {
            this._deactivateBuyerForChannel(buyerPeerId, channelId);
          }
          return;
        }

        const failedAttempts = retries + 1;
        debugWarn(`[SellerPayment] Failed to close channel (attempt ${failedAttempts}): ${this._formatError(closeResult.error)}`);
        this._closeRetryCount.set(channelId, failedAttempts);

        if (failedAttempts < SellerPaymentManager.MAX_CLOSE_RETRIES) {
          if (cleanupOnFailure) {
            this._deactivateBuyerForChannel(buyerPeerId, channelId);
          }
          return;
        }

        debugWarn(`[SellerPayment] close() failed ${failedAttempts} times for ${channelId.slice(0, 18)}... — falling back to timeout path`);
        this._channelStore.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
      }
    }

    // Clean up maps after successful close or exhausted retries
    this._forgetChannel(channelId, buyerPeerId);
  }

  /**
   * Drop all in-memory state for a channel that is no longer live. Does not
   * touch persisted status — callers set that first (SETTLED / TIMEOUT).
   */
  private _forgetChannel(channelId: string, buyerPeerId: string): void {
    if (this._oneOffChannelIds.delete(channelId)) {
      this._forgetChannelState(channelId);
      return;
    }
    this._forgetChannelState(channelId);
    this._deactivateBuyerForChannel(buyerPeerId, channelId);
  }

  private _forgetChannelState(channelId: string, { keepPendingOneOffClose = false } = {}): void {
    this._acceptedCumulative.delete(channelId);
    this._spent.delete(channelId);
    this._meteredTokens.delete(channelId);
    this._latestAuth.delete(channelId);
    this._channelWorkers.delete(channelId);
    this._closeRetryCount.delete(channelId);
    if (!keepPendingOneOffClose) this._pendingOneOffCloses.delete(channelId);
    this._reserveMax.delete(channelId);
    this._pendingTopUp.delete(channelId);
    this._topUpsAwaitingMetadata.delete(channelId);
    this._restartAsks.delete(channelId);
    this._blockedChannels.delete(channelId);
    this._lastSettledCumulative.delete(channelId);
    this._idleSettleAttemptAt.delete(channelId);
    this._hydratedChannelIds.delete(channelId);
    this._unacceptedOneOffs.delete(channelId);
    this._heldOneOffTopUps.delete(channelId);
    this._releaseAcceptedWaiters(channelId);
  }

  // ── In-flight request tracking ────────────────────────────────

  /** Mark a billable request as started for this buyer. */
  beginBillableRequest(buyerPeerId: string): void {
    this._inFlightRequests.set(buyerPeerId, (this._inFlightRequests.get(buyerPeerId) ?? 0) + 1);
  }

  /** Mark a billable request as fully accounted for (spend recorded, NeedAuth sent). */
  endBillableRequest(buyerPeerId: string): void {
    const next = (this._inFlightRequests.get(buyerPeerId) ?? 0) - 1;
    if (next > 0) this._inFlightRequests.set(buyerPeerId, next);
    else this._inFlightRequests.delete(buyerPeerId);
  }

  /** Whether this buyer has requests still being served and billed. */
  hasInFlightRequests(buyerPeerId: string): boolean {
    return (this._inFlightRequests.get(buyerPeerId) ?? 0) > 0;
  }

  /**
   * Whether a close transaction is in flight for this buyer's active channel.
   * Request admission refuses new billable work while this is true: the close
   * would remove the session mid-request and its spend would never be recorded.
   */
  hasClosingChannel(buyerPeerId: string): boolean {
    if (this._closingChannels.size === 0) return false;
    const session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    return session != null && this._closingChannels.has(session.sessionId);
  }

  /**
   * Wait (up to `timeoutMs`) for the close in flight on the buyer's active
   * channel. Returns whether it finished in time.
   */
  async waitForClosingChannel(buyerPeerId: string, timeoutMs: number): Promise<boolean> {
    const session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    const closing = session ? this._closingChannels.get(session.sessionId) : undefined;
    if (!closing) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    try {
      return await Promise.race([closing.then(() => true, () => true), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Disconnect handling ───────────────────────────────────────

  onBuyerDisconnect(buyerPeerId: string): void {
    const session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    if (!session) return;
    this._buyerDisconnectMarkers.set(buyerPeerId, {});

    const askLeftMs = this._restartAskLeftMs(session.sessionId);
    if (askLeftMs > 0) {
      // The buyer can come back and still send what a restart lost: the channel stays as it is until the window ends.
      setTimeout(() => {
        try {
          if (!this._paymentMuxFor?.(buyerPeerId)) this.onBuyerDisconnect(buyerPeerId);
        } catch (err) {
          debugWarn(`[SellerPayment] Failed to handle a disconnect after the restart window: ${this._formatError(err)}`);
        }
      }, askLeftMs).unref();
      return;
    }

    const settleOnDisconnect = this._config.settleOnDisconnect ?? true;

    // A request still being served has yet to record its spend on this channel:
    // keep it, and let the timeout checker close it once that is done.
    if (settleOnDisconnect && !this.hasInFlightRequests(buyerPeerId)) {
      const accepted = this._acceptedCumulative.get(session.sessionId) ?? 0n;
      if (accepted > 0n) {
        debugLog(`[SellerPayment] Buyer ${buyerPeerId.slice(0, 12)}... disconnected — closing channel immediately`);
        // Fire and forget settlement. Permanent close failures clean up according
        // to cleanupOnFailure; transient tx backpressure keeps channel state for retry.
        this.settleSession(buyerPeerId, { cleanupOnFailure: true }).catch((err) => {
          debugWarn(`[SellerPayment] Failed to close on disconnect: ${this._formatError(err)}`);
        });
        return;
      }
    }

    // Preserve session for reconnect; timeout checker handles ghost scenarios
    this._activeBuyers.delete(buyerPeerId);
    debugLog(`[SellerPayment] Buyer ${buyerPeerId.slice(0, 12)}... disconnected — channel ${session.sessionId.slice(0, 18)}... preserved for reconnect`);
  }

  // ── Stale session cleanup ────────────────────────────────────

  /**
   * Check for stale sessions and attempt to close them.
   * - Channels with a buyer SpendingAuth go through `settleSession()`: at once
   *   when the buyer disconnected, otherwise after the idle settle and idle
   *   close timeouts.
   * - Zombie channels (buyer gone, no auth, deadline elapsed) can be closed
   *   on-chain with `finalAmount == channel.settled`, which intentionally
   *   skips SpendingAuth verification and lets the seller release the lock,
   *   decrement activeChannelCount, and advance channel stats without buyer
   *   cooperation.
   * Called periodically and on startup for recovery.
   */
  async checkTimeouts(): Promise<void> {
    this._channelEnded?.retryDue();
    await this._checkOneOffChannels();
    const nowSecs = Math.floor(Date.now() / 1000);
    const activeChannels = this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER);

    for (const listed of activeChannels) {
      try {
        // Validate on-chain state — evict if channel no longer exists
        const onChainState = classifyOnChainChannel(
          await this._channelsClient.getSession(listed.sessionId),
        );
        if (!onChainState.exists && this._mayNotBeVisibleYet(listed)) continue;
        if (!onChainState.exists || (onChainState.status !== 'active' && onChainState.status !== 'unknown')) {
          this._evictStaleChannel(listed.sessionId, listed.peerId, `periodic check: on-chain status=${onChainState.exists ? onChainState.status : 'missing'}`);
          continue;
        }

        // Decide from the channel as it is now: during the reads and transactions awaited since it was
        // listed, its buyer may have signed or spent more, or the channel was closed or replaced.
        const channel = this._channelStore.getActiveChannelByPeer(listed.peerId, CHANNEL_ROLE.SELLER);
        if (channel?.sessionId !== listed.sessionId) continue;
        const accepted = this._acceptedCumulative.get(channel.sessionId)
          || (this._restorePersistedSpendingAuth(channel) ?? 0n);
        const closeRequested = this._mustStopServingForPendingClose(onChainState.channel);
        if (closeRequested) this._endRestartAsk(channel.sessionId);
        // The buyer asked on-chain to close, as startup checks; read from the
        // state this pass already has, it costs no extra call.
        if (closeRequested && onChainState.status === 'active') {
          this._closeRequestedChannel(channel, onChainState.channel.settled);
          continue;
        }
        if (this._topUpRestoreDeferred.delete(channel.sessionId)) {
          this._restorePendingTopUp(channel, onChainState.channel.deposit, Number(onChainState.channel.deadline));
        }
        // A top-up deferred while its auth's signed metadata waited for the
        // channels contract probe: no buyer message may come to retry it.
        if (this._topUpsAwaitingMetadata.has(channel.sessionId) && !this._topUpsRunning.has(channel.sessionId)) {
          if (this._pendingTopUp.has(channel.sessionId)) this._scheduleTopUp(channel.peerId, channel.sessionId);
          else this._topUpsAwaitingMetadata.delete(channel.sessionId);
        }

        const buyerDisconnected = !this._activeBuyers.has(channel.peerId);
        const hydratedZeroAuthExpired = accepted === 0n
          && this._hydratedChannelIds.has(channel.sessionId)
          && nowSecs > channel.deadline;

        // Requests still being served bill this channel: a later pass closes it.
        if (this.hasInFlightRequests(channel.peerId)) continue;

        // If we have auths and the buyer is disconnected, try to close
        if (accepted > 0n && buyerDisconnected) {
          debugLog(`[SellerPayment] Channel ${channel.sessionId.slice(0, 18)}... buyer disconnected — attempting close`);
          await this.settleSession(channel.peerId);
          continue;
        }
        if (accepted > 0n) {
          // The buyer did not send again what a restart lost: close as its next request would.
          if (this._restartAskOver(channel.sessionId) && !this.isTopUpRunning(channel.sessionId)) {
            void this.closeSessionWhenIdle(channel.peerId).catch((err) => {
              debugWarn(`[SellerPayment] Failed to close ${channel.sessionId.slice(0, 18)}... after the restart window: ${this._formatError(err)}`);
            });
            continue;
          }
          // 'unknown' means the RPC returned partial data: a later pass reads it again.
          if (onChainState.status === 'active') {
            await this._settleOrCloseIdleChannel(channel, onChainState.channel.settled);
          }
          continue;
        }
        // No auths, buyer gone, deadline elapsed: close with the current
        // on-chain settled amount. The contract skips signature verification
        // when finalAmount == settled, so this safely cleans up zombie
        // channels without claiming any unproven spend.
        if (accepted === 0n && (buyerDisconnected || hydratedZeroAuthExpired) && nowSecs > channel.deadline) {
          if (onChainState.status !== 'active') {
            // 'unknown' means the RPC returned partial data. Evict locally
            // rather than risking a close() against an ambiguous channel.
            this._evictStaleChannel(
              channel.sessionId,
              channel.peerId,
              'no auths, past deadline, on-chain status unknown',
              CHANNEL_STATUS.TIMEOUT,
            );
            continue;
          }
          await this._closeWithoutAuth(channel.sessionId, channel.peerId, onChainState.channel.settled);
        }
      } catch (err) {
        debugWarn(`[SellerPayment] Failed to process channel ${listed.sessionId.slice(0, 18)}...: ${this._formatError(err)}`);
      }
    }

    await this._retryTimedOutCloses();
  }

  /**
   * Idle settle and idle close for a paid channel, judged from the stored
   * channel: `updatedAt` moves only with buyer auths and recorded spend, and
   * survives restarts. The session tracker's timers cover only buyers that
   * sent a request to this process, so a channel reloaded after a restart
   * whose buyer never returns would otherwise stay open, and unsettled, for
   * good.
   */
  private async _settleOrCloseIdleChannel(channel: StoredChannel, onChainSettled: bigint): Promise<void> {
    const { sessionId: channelId, peerId } = channel;
    // Payment work running on the channel can settle or raise the signed amount (a buyer's higher auth waits for
    // the reserve refresh): a later pass uses its outcome.
    if (this._idleCloses.has(channelId) || this._closingChannels.has(channelId)
      || this._topUpsRunning.has(channelId) || this._reserveRefreshes.has(channelId)) return;
    const idleMs = Date.now() - channel.updatedAt;
    // A buyer asked after a restart may still answer: only the close waits for that.
    if (this._restartAskLeftMs(channelId) === 0 && idleMs >= (this._config.closeIdleMs ?? DEFAULT_CLOSE_IDLE_MS)) {
      if (this._getSettleParams(channelId).amount < onChainSettled) {
        // The stored auth can't be submitted below the settled amount. One at that amount still goes along
        // (settleSession): a colony pool pays its workers from it.
        await this._closeWithoutAuth(channelId, peerId, onChainSettled);
      } else {
        await this.settleSession(peerId, { cleanupOnFailure: true });
      }
    } else if (idleMs >= this._settlementIdleMs) {
      await this._settleIdleChannel(channelId, onChainSettled);
    }
  }

  /**
   * Retry closing channels whose close attempts were exhausted (status
   * timeout) but which may still be open on-chain, holding the buyer's
   * reserve. Runs at a slow cadence. The buyer's latest SpendingAuth is tried
   * first; once that keeps failing the channel is closed at the amount already
   * settled on-chain, which releases the rest of the reserve to the buyer.
   *
   * A channel stays eligible, however old, until a settlement is recorded for
   * it: on a successful close, or once the chain shows it ended. Each attempt
   * refreshes the row, so the batch moves on to channels not tried yet.
   */
  private async _retryTimedOutCloses(): Promise<void> {
    const now = Date.now();
    if (now - this._lastTimedOutCloseRetryAt < TIMED_OUT_CLOSE_RETRY_INTERVAL_MS) return;
    this._lastTimedOutCloseRetryAt = now;

    const channels = this._channelStore.getUnsettledChannelsByStatus(
      CHANNEL_ROLE.SELLER,
      CHANNEL_STATUS.TIMEOUT,
      TIMED_OUT_CLOSE_RETRY_BATCH,
    );
    for (const channel of channels) {
      const channelId = channel.sessionId;
      if (this._closingChannels.has(channelId)) continue;
      try {
        const state = classifyOnChainChannel(await this._channelsClient.getSession(channelId));
        if (state.status === CHANNEL_STATUS.SETTLED) {
          this._recordClosed(channelId, state.channel.settled);
          this._timedOutCloseAttempts.delete(channelId);
          continue;
        }
        if (!state.exists || state.status === CHANNEL_STATUS.TIMEOUT) {
          // Withdrawn by the buyer: nothing left for the seller to close.
          const settled = state.exists ? state.channel.settled : 0n;
          const notice = this._endChannel(channelId, CHANNEL_STATUS.TIMEOUT, settled.toString());
          this._timedOutCloseAttempts.delete(channelId);
          if (notice) this._deliverChannelEnded(notice);
          continue;
        }
        if (state.status !== CHANNEL_STATUS.ACTIVE) {
          // Partial RPC data; read it again on a later pass.
          this._channelStore.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
          continue;
        }

        const attempts = this._timedOutCloseAttempts.get(channelId) ?? 0;
        const authAmount = BigInt(channel.authMax || '0');
        const authSig = settleableStoredSig(channel);
        const authUsable = attempts < TIMED_OUT_AUTH_CLOSE_ATTEMPTS
          && authAmount > state.channel.settled
          && authAmount <= state.channel.deposit;
        // Closing at the settled amount needs no signature; Channels skips verification. The
        // latest auth at that amount still goes along: a colony pool verifies it and pays its
        // worker attribution from what the channel held unattributed.
        const atSettled = Boolean(authSig) && attempts < TIMED_OUT_AUTH_CLOSE_ATTEMPTS && authAmount === state.channel.settled;
        // Only an auth above the settled amount advances settlement (and counts as an attempt).
        const useAuth = Boolean(authSig) && authUsable;
        const carriedSig = useAuth || atSettled ? authSig : null;
        const amount = useAuth ? authAmount : state.channel.settled;
        const metadata = carriedSig ? await this._storedAuthMetadata(channel) : '0x';
        // Closed on a later pass, once the domain its auth was signed in is known.
        if (metadata === null) continue;
        const sig = carriedSig ?? '0x';

        debugLog(
          `[SellerPayment] Retrying close of timed-out channel ${channelId.slice(0, 18)}... ` +
          `at ${amount} (${useAuth ? 'latest auth' : 'settled amount'})`,
        );
        const closeResult = await this._submitClose(
          channelId,
          amount,
          () => this._channelsClient.close(this._signer, channelId, amount, metadata, sig),
        );
        if (closeResult.closed) {
          this._recordClosed(channelId, closeResult.amount);
          this._timedOutCloseAttempts.delete(channelId);
          continue;
        }
        if (useAuth && !this._isRetryableTxSubmissionFailure(closeResult.error)) {
          this._timedOutCloseAttempts.set(channelId, attempts + 1);
        }
        this._channelStore.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
        debugWarn(
          `[SellerPayment] Retry close of timed-out channel ${channelId.slice(0, 18)}... failed: ` +
          `${this._formatError(closeResult.error)}`,
        );
      } catch (err) {
        this._channelStore.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
        debugWarn(`[SellerPayment] Failed to retry timed-out channel ${channelId.slice(0, 18)}...: ${this._formatError(err)}`);
      }
    }
  }

  /**
   * Close the seller's previous channel before accepting a replacement
   * ReserveAuth from the same buyer. Buyers may lose local channel state and
   * generate a new channel ID while the previous reserve remains active
   * on-chain. The contract rejects a second active channel for the same pair,
   * so recover synchronously using the seller's durable state instead of
   * leaving both peers in an unrecoverable negotiation loop.
   */
  private async _closeSupersededChannel(channel: StoredChannel): Promise<boolean> {
    const channelId = channel.sessionId;
    // Requests still being served bill this channel; the buyer retries the
    // replacement once they are done.
    if (this.hasInFlightRequests(channel.peerId)) return false;
    // Auths parked behind a mining top-up need the buyer lock this reserve
    // holds, and the close must wait for them: closing here would deadlock
    // or settle below what the buyer signed. The buyer retries once they land.
    if (this._overCeilingAuths.has(channelId)) return false;
    const accepted = this._acceptedCumulative.get(channelId)
      ?? this._restorePersistedSpendingAuth(channel)
      ?? 0n;

    try {
      if (accepted > 0n) {
        // The buyer retries the replacement once the auth's signed metadata is known.
        const repair = this._restoreSignedMetadataIfMissing(channelId);
        if (repair && !(await repair)) return false;
        const { amount, metadata, sig } = this._getSettleParams(channelId);
        const closeResult = await this._submitClose(
          channelId,
          amount,
          () => this._channelsClient.close(this._signer, channelId, amount, metadata, sig),
        );
        if (!closeResult.closed) return false;
        this._evictStaleChannel(
          channelId,
          channel.peerId,
          'closed before replacement reserve',
          CHANNEL_STATUS.SETTLED,
        );
      } else {
        const onChainState = classifyOnChainChannel(await this._channelsClient.getSession(channelId));
        if (!onChainState.exists || onChainState.status !== 'active') {
          this._evictStaleChannel(
            channelId,
            channel.peerId,
            `replacement reserve: on-chain status=${onChainState.exists ? onChainState.status : 'missing'}`,
          );
        } else {
          const closeResult = await this._submitClose(
            channelId,
            onChainState.channel.settled,
            () => this._channelsClient.close(
              this._signer,
              channelId,
              onChainState.channel.settled,
              '0x',
              '0x',
            ),
          );
          if (!closeResult.closed) return false;
          this._evictStaleChannel(
            channelId,
            channel.peerId,
            'zero-auth channel closed before replacement reserve',
            CHANNEL_STATUS.SETTLED,
          );
        }
      }
      return true;
    } catch (err) {
      debugWarn(
        `[SellerPayment] Failed to close superseded channel ${channelId.slice(0, 18)}...: ` +
        `${this._formatError(err)}`,
      );
      return false;
    }
  }

  /**
   * A channel the periodic check finds its buyer asked on-chain to close: the
   * event may never have reached this process (it was offline, or the poller
   * started later), or the close it started was deferred or failed. The buyer
   * can withdraw once the grace period ends, so no idle timer waits, and every
   * pass tries again until the channel ends.
   *
   * It admits no new request first. Then, in the background and as the one
   * close of the channel (closeSessionWhenIdle joins it), the requests being
   * served record their spend and the buyer's auths for them arrive. Only then
   * does it decide: nothing signed, it is cleaned up locally as on the event;
   * an auth the chain has settled past, it closes at the settled amount, which
   * needs no signature; otherwise it closes at the latest auth.
   */
  private _closeRequestedChannel(channel: StoredChannel, onChainSettled: bigint): void {
    const { sessionId: channelId, peerId } = channel;
    this._blockedChannels.add(channelId);
    if (this._idleCloses.has(channelId) || this._closingChannels.has(channelId)) return;
    // Starts after it is registered below, so its `finally` finds itself there,
    // and ends with the close: a pass right after it can start another.
    const close: Promise<void> = Promise.resolve().then(async () => {
      try {
        await this._drainForClose(peerId, channelId, onChainSettled);
        if (this._channelStore.getActiveChannelByPeer(peerId, CHANNEL_ROLE.SELLER)?.sessionId !== channelId) return;
        if ((this._acceptedCumulative.get(channelId) ?? 0n) === 0n) {
          await this.handleCloseRequested(channelId);
        } else if (this._getSettleParams(channelId).amount < onChainSettled) {
          await this._closeWithoutAuth(channelId, peerId, onChainSettled);
        } else {
          await this.settleSession(peerId);
        }
      } catch (err) {
        debugWarn(`[SellerPayment] Failed to close ${channelId.slice(0, 18)}... after its close request: ${this._formatError(err)}`);
      } finally {
        if (this._idleCloses.get(channelId) === close) this._idleCloses.delete(channelId);
      }
    });
    this._idleCloses.set(channelId, close);
  }

  /**
   * Wait for the requests the buyer's channel is serving to record their spend,
   * and for the buyer's auths for them: a close must claim that work, not only
   * what was accepted before. Spend the chain has already settled
   * (`onChainSettled`) needs no auth, so nothing is awaited for it.
   */
  private async _drainForClose(buyerPeerId: string, channelId: string, onChainSettled = 0n): Promise<void> {
    const drainDeadline = Date.now() + IDLE_CLOSE_DRAIN_MS;
    while (this.hasInFlightRequests(buyerPeerId) && Date.now() < drainDeadline) {
      await new Promise((resolve) => setTimeout(resolve, IDLE_CLOSE_POLL_MS));
    }
    // The buyer's auths for the work just finished are still on the wire or
    // queued behind the lock: close at them, not at what was accepted before.
    await this.waitForPendingAuths(buyerPeerId);
    const spent = this._spent.get(channelId) ?? 0n;
    const ceiling = this._reserveMax.get(channelId) ?? 0n;
    const claimable = ceiling > 0n && spent > ceiling ? ceiling : spent;
    if ((this._acceptedCumulative.get(channelId) ?? 0n) < claimable && claimable > onChainSettled) {
      await this.awaitAcceptedAtLeast(channelId, claimable, CLOSE_CATCH_UP_WAIT_MS);
      await this.waitForPendingAuths(buyerPeerId);
    }
  }

  /**
   * Close a zombie channel (buyer gone, no signed auth or only one below the
   * settled amount) using the current on-chain settled cumulative as
   * finalAmount. This intentionally settles no additional spend, but still
   * marks the channel closed and releases the remaining reserved deposit back
   * to the buyer.
   */
  private async _closeWithoutAuth(channelId: string, peerId: string, onChainSettled: bigint): Promise<void> {
    const retries = this._closeRetryCount.get(channelId) ?? 0;
    if (retries >= SellerPaymentManager.MAX_CLOSE_RETRIES) {
      debugWarn(`[SellerPayment] Zombie close failed ${retries} times for ${channelId.slice(0, 18)}... — falling back to local eviction`);
      this._evictStaleChannel(channelId, peerId, 'no auths, past deadline, close retries exhausted', CHANNEL_STATUS.TIMEOUT);
      return;
    }

    debugLog(`[SellerPayment] Closing zombie channel ${channelId.slice(0, 18)}... finalAmount=${onChainSettled} (attempt ${retries + 1}/${SellerPaymentManager.MAX_CLOSE_RETRIES})`);
    const closeResult = await this._submitClose(
      channelId,
      onChainSettled,
      () => this._channelsClient.close(this._signer, channelId, onChainSettled, '0x', '0x'),
    );
    if (closeResult.closed) {
      this._closeRetryCount.delete(channelId);
      this._evictStaleChannel(channelId, peerId, 'zombie closed on-chain', CHANNEL_STATUS.SETTLED, closeResult.amount.toString());
    } else if (this._isRetryableTxSubmissionFailure(closeResult.error)) {
      debugWarn(
        `[SellerPayment] Zombie close ${this._retryableCloseReason(closeResult.error)} for ${channelId.slice(0, 18)}... ` +
        `— keeping channel for retry: ${this._formatError(closeResult.error)}`,
      );
    } else {
      this._closeRetryCount.set(channelId, retries + 1);
      debugWarn(`[SellerPayment] Zombie close failed (attempt ${retries + 1}): ${this._formatError(closeResult.error)}`);
    }
  }

  // ── Queries ───────────────────────────────────────────────────

  /**
   * Stop serving a buyer's channel when its SpendingAuth can no longer be
   * received (e.g. it exceeds the payment frame limit). The close at the last
   * accepted auth starts right away, so the buyer's reserve is on its way back
   * before the next request answers 402 channel_exhausted and the buyer opens
   * a replacement, instead of retrying the same channel forever.
   */
  blockChannelForBuyer(buyerPeerId: string, reason: string): boolean {
    const session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    if (!session || this._blockedChannels.has(session.sessionId)) return false;
    this._blockedChannels.add(session.sessionId);
    debugWarn(
      `[SellerPayment] Blocking channel ${session.sessionId.slice(0, 18)}... for buyer ${buyerPeerId.slice(0, 12)}...: ${reason}`,
    );
    void this.closeSessionWhenIdle(buyerPeerId).catch((err) => {
      debugWarn(`[SellerPayment] Failed to close blocked channel ${session.sessionId.slice(0, 18)}...: ${this._formatError(err)}`);
    });
    return true;
  }

  /**
   * Close the buyer's active channel once the requests it is already serving
   * have recorded their spend on it; one close per channel however many
   * callers ask. Requests admitted earlier would otherwise lose their billing
   * or charge it to a replacement channel.
   */
  closeSessionWhenIdle(buyerPeerId: string): Promise<void> {
    const session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    if (!session) return Promise.resolve();
    const channelId = session.sessionId;
    const pending = this._idleCloses.get(channelId);
    if (pending) {
      // The channel went on and is to be closed for another reason: the waiting close does not stop.
      if (!this._restartAsks.has(channelId)) this._restartCloses.delete(channelId);
      return pending;
    }
    if (this._restartAsks.has(channelId)) this._restartCloses.add(channelId);
    const close = (async () => {
      await this._drainForClose(buyerPeerId, channelId);
      if (this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER)?.sessionId !== channelId) return;
      // The top-up a restart left behind runs or has landed meanwhile: the channel goes on.
      // A top-up that fails for good blocks the channel first, and does close it.
      if (this._restartCloses.has(channelId) && !this._blockedChannels.has(channelId)
        && (this.isTopUpRunning(channelId) || !this._restartAsks.has(channelId))) {
        // Removed here, not once the promise settles: a close asked for right now must start its own.
        this._idleCloses.delete(channelId);
        this._restartCloses.delete(channelId);
        return;
      }
      if ((this._acceptedCumulative.get(channelId) ?? 0n) > 0n || !this._blockedChannels.has(channelId)) {
        await this.settleSession(buyerPeerId);
        return;
      }
      // A blocked channel with nothing accepted: settleSession would only
      // defer to the timeout checker and forget the block. Close at the
      // on-chain settled amount (no signature needed) so the reserve is
      // released now; if that fails the channel stays blocked and the timeout
      // checker retries.
      const onChain = classifyOnChainChannel(await this._channelsClient.getSession(channelId));
      if (onChain.status === 'active') {
        await this._closeWithoutAuth(channelId, buyerPeerId, onChain.channel.settled);
      }
    })().finally(() => {
      if (this._idleCloses.get(channelId) !== close) return;
      this._idleCloses.delete(channelId);
      this._restartCloses.delete(channelId);
    });
    this._idleCloses.set(channelId, close);
    return close;
  }

  hasSession(buyerPeerId: string): boolean {
    return this._activeBuyers.has(buyerPeerId);
  }

  /** Get the active session for a buyer peer, or null. */
  getChannelByPeer(buyerPeerId: string): StoredChannel | null {
    return this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
  }

  /** Get total USDC spent for a session (sum of recordSpend calls). */
  getCumulativeSpend(sessionId: string): bigint {
    return this._spent.get(sessionId) ?? 0n;
  }

  /** Get the highest accepted cumulative amount for a session. */
  getAcceptedCumulative(sessionId: string): bigint {
    return this._acceptedCumulative.get(sessionId) ?? 0n;
  }

  /** Get the on-chain reserve budget ceiling for a session. */
  getReserveMax(sessionId: string): bigint {
    return this._reserveMax.get(sessionId) ?? 0n;
  }

  /** Get the effective reserve max for serving decisions. Pending topUps do not count until confirmed on-chain. */
  getEffectiveReserveMax(sessionId: string): bigint {
    return this.getReserveMax(sessionId);
  }

  /**
   * Raise the local reserve ceiling to the channel's on-chain deposit when it
   * is behind: a top-up that confirmed while the seller stopped is not in the
   * store. Checked before treating a channel as exhausted or rejecting an
   * auth above the ceiling, so a stale ceiling never closes a channel early.
   * Never lowers the ceiling. Concurrent callers share one read, and a channel
   * is read at most once per interval. Returns the effective ceiling.
   */
  async refreshReserveMaxFromChain(channelId: string): Promise<bigint> {
    return (await this._refreshReserveCeiling(channelId)).ceiling;
  }

  /**
   * The effective ceiling, and whether it reflects a successful chain read
   * (now or within the interval). A failed read returns the stored ceiling,
   * unverified, and is retried on the next call.
   */
  private _refreshReserveCeiling(channelId: string): Promise<{ ceiling: bigint; verified: boolean }> {
    const pending = this._reserveRefreshes.get(channelId);
    if (pending) return pending;
    if (Date.now() - (this._reserveRefreshedAt.get(channelId) ?? 0) < RESERVE_REFRESH_MIN_INTERVAL_MS) {
      return Promise.resolve({ ceiling: this.getEffectiveReserveMax(channelId), verified: true });
    }
    const refresh = this._readReserveMaxFromChain(channelId).then((verified) => {
      if (verified) {
        this._reserveRefreshedAt.set(channelId, Date.now());
        if (this._reserveRefreshedAt.size > 1_024) this._reserveRefreshedAt.delete(this._reserveRefreshedAt.keys().next().value!);
      }
      return { ceiling: this.getEffectiveReserveMax(channelId), verified };
    }).finally(() => {
      this._reserveRefreshes.delete(channelId);
    });
    this._reserveRefreshes.set(channelId, refresh);
    return refresh;
  }

  /** A top-up to `submitted` is on chain with `settled`: raise the ceiling, and forget the stored top-up up to that amount. */
  private _finishLandedTopUp(channelId: string, submitted: bigint, ceiling: bigint, deadline: number, settled: bigint): void {
    this._updateReserveCeiling(channelId, ceiling, deadline);
    this._lastSettledCumulative.set(channelId, settled);
    this._clearPersistedTopUp(channelId, submitted);
  }

  /**
   * The channel as read on chain if a top-up to `newMaxAmount` is there: the channel is active, not
   * asked to close (unless the seller serves while a close is pending), and its deposit covers the
   * amount; null otherwise, or if the read fails. A deposit still short of the amount is read once
   * more after a short wait, since the RPC backend that answered may not have the top-up's block
   * yet; a stopping seller does not wait. Only reads: the caller adopts the result.
   */
  private async _landedTopUpChannel(channelId: string, newMaxAmount: bigint): Promise<ChannelInfo | null> {
    let channel = await this._readServableChannel(channelId);
    if (channel && channel.deposit < newMaxAmount && !this._connectionsClosed) {
      debugWarn(`[SellerPayment] Failed topUp's channel deposit ${channel.deposit} is below ${newMaxAmount}; reading it again: channel=${channelId.slice(0, 18)}...`);
      await new Promise<void>((resolve) => setTimeout(resolve, LANDED_TOP_UP_RECHECK_MS));
      channel = await this._readServableChannel(channelId);
    }
    return channel && channel.deposit >= newMaxAmount ? channel : null;
  }

  /** The buyer asked to close the channel and this seller does not serve while a close is pending. */
  private _mustStopServingForPendingClose(channel: ChannelInfo): boolean {
    return channel.closeRequestedAt > 0n && !this._serveWhileClosePending;
  }

  /** The channel as read on chain if it is active and not asked to close (unless the seller serves while a close is pending); null otherwise or if the read fails. */
  private async _readServableChannel(channelId: string): Promise<ChannelInfo | null> {
    let state: OnChainChannelState;
    try {
      state = classifyOnChainChannel(await this._channelsClient.getSession(channelId));
    } catch (err) {
      debugWarn(`[SellerPayment] Could not read a failed topUp's channel: channel=${channelId.slice(0, 18)}... error=${this._formatError(err)}`);
      return null;
    }
    if (!state.exists || state.status !== 'active') return null;
    if (this._mustStopServingForPendingClose(state.channel)) return null;
    return state.channel;
  }

  /** Raise the ceiling (and the deadline, which a top-up raises with it) to the chain's when it is behind. Returns whether the read succeeded. */
  private async _readReserveMaxFromChain(channelId: string): Promise<boolean> {
    try {
      const state = classifyOnChainChannel(await this._channelsClient.getSession(channelId));
      const current = this._reserveMax.get(channelId) ?? 0n;
      if (state.exists && state.status === 'active') {
        if (this._mustStopServingForPendingClose(state.channel)) this._endRestartAsk(channelId);
        const ceilingRaised = this._syncReserveWithChain(channelId, state.channel.deposit, Number(state.channel.deadline));
        if (ceilingRaised) {
          debugLog(`[SellerPayment] Reserve ceiling ${current} behind on-chain deposit ${state.channel.deposit}: channel=${channelId.slice(0, 18)}...`);
        }
      }
      return true;
    } catch (err) {
      debugWarn(`[SellerPayment] Reserve ceiling refresh failed: channel=${channelId.slice(0, 18)}... error=${this._formatError(err)}`);
      return false;
    }
  }

  /**
   * Bring a channel's reserve up to a chain read. A larger deposit means a
   * top-up landed: store it with its deadline. An equal deposit is the same
   * reserve (the contract moves the deadline only in a top-up, which raises
   * the deposit), so a stored deadline that differs is repaired, as for a row
   * saved before the store kept a top-up's deadline. A smaller one is a
   * lagging read and changes nothing. Returns whether the ceiling was raised.
   */
  private _syncReserveWithChain(channelId: string, onChainDeposit: bigint, onChainDeadline: number): boolean {
    const current = this._reserveMax.get(channelId) ?? 0n;
    if (onChainDeposit > current) {
      this._updateReserveCeiling(channelId, onChainDeposit, onChainDeadline);
      return true;
    }
    if (onChainDeposit === current && onChainDeposit > 0n && onChainDeadline > 0) {
      const session = this._channelStore.getChannel(channelId);
      if (session && session.deadline !== onChainDeadline) {
        this._updateReserveCeiling(channelId, onChainDeposit, onChainDeadline);
      }
    }
    return false;
  }

  /** Set a channel's reserve ceiling and its deadline, which a top-up raises with it, in memory and in the store. */
  private _updateReserveCeiling(channelId: string, reserveMax: bigint, deadline: number): void {
    this._reserveMax.set(channelId, reserveMax);
    // Not once the buyer asked to close on chain (_endRestartAsk): the channel stays due for close.
    if (this._restartAsks.get(channelId) !== 0 && this.getCumulativeSpend(channelId) <= reserveMax) this._restartAsks.delete(channelId);
    const session = this._channelStore.getChannel(channelId);
    if (!session) return;
    session.previousConsumption = reserveMax.toString(); // repurposed: stores reserveMax
    session.deadline = deadline;
    // Not buyer activity: `updatedAt` stays, so the channel's idle time is unchanged.
    this._channelStore.upsertChannel(session);
  }

  /** Whether this channel is blocked from serving more paid work. */
  isChannelBlocked(sessionId: string): boolean {
    return this._blockedChannels.has(sessionId);
  }

  /** Whether a topUp is pending (on-chain call deferred). */
  hasPendingTopUp(sessionId: string): boolean {
    return this._pendingTopUp.has(sessionId);
  }

  private static readonly DEFAULT_SUGGESTED_AMOUNT = 1_000_000n; // $1.00 — matches contract FIRST_SIGN_CAP and buyer default

  /**
   * The first reserve to suggest: the seller's `suggestedReserveAmount`, never
   * under one request's minimum budget and never over the contract's
   * first-sign cap. An unreadable setting falls back to the default.
   */
  private _suggestedReserveAmount(minBudgetPerRequest: string): bigint {
    const cap = SellerPaymentManager.DEFAULT_SUGGESTED_AMOUNT;
    // Config files are JSON: accept the documented string and an unquoted whole number.
    const configured: unknown = this._config.suggestedReserveAmount;
    const text = typeof configured === 'string'
      ? configured.trim()
      : typeof configured === 'number' && Number.isSafeInteger(configured) ? String(configured) : '';
    if (!/^[0-9]+$/.test(text)) return cap;
    const amount = BigInt(text);
    const floor = /^[0-9]+$/.test(minBudgetPerRequest) ? BigInt(minBudgetPerRequest) : 0n;
    if (amount <= 0n || amount > cap) return cap;
    // The request minimum lifts a low value; the cap still wins when the minimum is above it.
    const lifted = amount < floor ? floor : amount;
    return lifted > cap ? cap : lifted;
  }

  /**
   * Build the PaymentRequired payload for a buyer that doesn't have a session.
   */
  getPaymentRequirements(
    requestId: string,
    buyerPeerId?: string,
    pricing?: { inputUsdPerMillion?: number; outputUsdPerMillion?: number; cachedInputUsdPerMillion?: number },
  ): PaymentRequiredPayload {
    const minBudgetPerRequest = this._config.minBudgetPerRequest ?? DEFAULT_MIN_BUDGET_PER_REQUEST;

    let suggestedAmount = this._suggestedReserveAmount(minBudgetPerRequest);
    if (buyerPeerId) {
      const priorSession = this._channelStore.getLatestChannel(buyerPeerId, 'seller');
      if (priorSession && priorSession.status === CHANNEL_STATUS.SETTLED) {
        // Returning buyer with proven history — could use a different amount
        // For now, use the same amount as for a new buyer
        suggestedAmount = this._suggestedReserveAmount(minBudgetPerRequest);
      }
    }

    return {
      minBudgetPerRequest,
      suggestedAmount: suggestedAmount.toString(),
      requestId,
      ...(pricing?.inputUsdPerMillion != null ? { inputUsdPerMillion: pricing.inputUsdPerMillion } : {}),
      ...(pricing?.outputUsdPerMillion != null ? { outputUsdPerMillion: pricing.outputUsdPerMillion } : {}),
      ...(pricing?.cachedInputUsdPerMillion != null ? { cachedInputUsdPerMillion: pricing.cachedInputUsdPerMillion } : {}),
    };
  }

  /**
   * Shutdown drain: every open channel, one-off ones too, has the usual
   * catch-up time (at most `timeoutMs`) for its buyer to sign for the work
   * already served and for SpendingAuths parked behind a mining top-up to be
   * judged. A buyer that has left signs nothing more: only what it already sent
   * is waited for. A parked auth is held only in memory, so one whose top-up
   * takes longer is lost, unless its buyer comes back and signs again.
   */
  async drainPendingPayments(timeoutMs: number, isBuyerConnected: (peerId: string) => boolean = () => true): Promise<void> {
    const windowMs = Math.min(CLOSE_CATCH_UP_WAIT_MS, timeoutMs);
    const deadline = Date.now() + windowMs;
    const channels = [CHANNEL_KIND.PAID, CHANNEL_KIND.ONE_OFF].flatMap((kind) => this._channelStore.getActiveChannels(CHANNEL_ROLE.SELLER, kind));
    await Promise.all(channels.map(async ({ sessionId, peerId }) => {
      const spent = this.getCumulativeSpend(sessionId);
      if (isBuyerConnected(peerId)) {
        if (!await this.awaitAcceptedAtLeast(sessionId, spent, windowMs)) {
          debugWarn(`[SellerPayment] Stopping without the final SpendingAuth for ${sessionId.slice(0, 18)}...`);
        }
      } else if (this.getAcceptedCumulative(sessionId) < spent) {
        const handling = this._buyerLocks.get(this._buyerLockKey(peerId, sessionId, this.isOneOffChannel(sessionId)));
        if (handling) await withTimeout(handling, windowMs, 'not in time').catch(() => {});
      }
      await this._waitForOverCeilingAuths(sessionId, deadline - Date.now());
    }));
  }

  /**
   * The last step of a stop, once the channel store is closed: no transaction is waited for or sped up any
   * more. What is not mined yet stays stored as it was, and the next start reads its outcome from the chain.
   * Before the store is closed, a top-up whose wait ends here would be recorded as failed.
   */
  stopWaiting(): void {
    this._waitingStopped = true;
    this._channelsClient.stopWaiting();
  }

  /** Shutdown has begun: no new channel is reserved or recovered from here on. */
  beginDrain(): void {
    this._draining = true;
  }

  // ── Buyer-requested cooperative close ─────────────────────────

  /**
   * Handle a buyer's CloseChannelRequest: close the channel on-chain right
   * away so the buyer's reserve is released without the `requestClose()` →
   * 15-minute grace → `withdraw()` detour.
   *
   * The seller only agrees when it is not mid-accumulation with this buyer:
   * no billable request in flight, and no served work the buyer has not signed
   * for. It closes at `max(own last-accepted auth, buyer-supplied auth)`, so a
   * buyer cannot use this path to settle below what it already owes, and a
   * seller that lost the buyer's latest auth can still be paid in full by the
   * copy the buyer attaches.
   */
  async handleCloseChannelRequest(
    buyerPeerId: string,
    payload: CloseChannelRequestPayload,
    paymentMux: PaymentMux,
  ): Promise<CloseChannelResultPayload> {
    const reject = (
      code: CloseChannelRejectCode,
      reason: string,
      extra: Partial<CloseChannelResultPayload> = {},
    ): CloseChannelResultPayload => {
      debugLog(`[SellerPayment] Declining close of ${payload.channelId.slice(0, 18)}... — ${code}: ${reason}`);
      return { version: 1, channelId: payload.channelId, status: 'rejected', code, reason, ...extra };
    };
    // Not the buyer's fault: the same close is retried once the RPC answers.
    const rejectUnresolvedDomain = () => reject('close_failed', CHANNELS_DOMAIN_UNRESOLVED_MESSAGE, {
      retryAfterMs: CLOSE_RETRY_AFTER_MS,
    });

    let session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    if (!session) {
      return reject('no_channel', 'no active channel for this buyer');
    }
    if (session.sessionId.toLowerCase() !== payload.channelId.toLowerCase()) {
      return reject('no_channel', `active channel is ${session.sessionId}, not the requested channel`);
    }

    const channelId = session.sessionId;

    if (this.hasInFlightRequests(buyerPeerId)) {
      return reject('busy', 'a request is still being served on this channel', {
        retryAfterMs: CLOSE_RETRY_AFTER_MS,
      });
    }
    if (this._closingChannels.has(channelId)) {
      return reject('busy', 'a close is already in flight for this channel', {
        retryAfterMs: CLOSE_RETRY_AFTER_MS,
      });
    }

    // Let any SpendingAuth already being processed finish before reading the
    // accepted cumulative, then re-check the channel still exists.
    await this.waitForPendingAuths(buyerPeerId);
    session = this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER);
    if (!session || session.sessionId !== channelId) {
      return reject('no_channel', 'channel was retired while the close request was being processed');
    }

    // Our own auth is what the buyer's is compared with: if memory dropped the
    // channel while the store kept its signed auth, bring it back first, or a
    // lower buyer auth would replace it in the store and the close would lose
    // the difference. An auth cleared for being below the on-chain settled
    // amount leaves the accepted cumulative in place and stays cleared.
    if ((this._acceptedCumulative.get(channelId) ?? 0n) === 0n) {
      this._restorePersistedSpendingAuth(session);
    }

    // Verify the buyer's optional auth before comparing it with our own.
    let buyerAuth: LatestAuth | null;
    try {
      buyerAuth = await this._verifyBuyerCloseAuth(session, payload);
    } catch (err) {
      if (err instanceof ChannelsDomainUnresolvedError) return rejectUnresolvedDomain();
      return reject('invalid_auth', err instanceof Error ? err.message : String(err));
    }
    if (buyerAuth) {
      // An auth above the deposit cannot be settled: close() would revert and
      // the channel would stay open. Keep the settleable auth instead.
      const { ceiling, verified } = await this._refreshReserveCeiling(channelId);
      if (ceiling > 0n && buyerAuth.cumulativeAmount > ceiling && !verified) {
        // The stored ceiling may just be stale: never drop the buyer's auth on it.
        return reject('close_failed', 'could not read the on-chain deposit to check the close authorization', {
          retryAfterMs: CLOSE_RETRY_AFTER_MS,
        });
      }
      if (ceiling > 0n && buyerAuth.cumulativeAmount > ceiling) {
        debugWarn(
          `[SellerPayment] Ignoring close auth above the deposit: cumulative=${buyerAuth.cumulativeAmount} ` +
          `> reserveMax=${ceiling} channel=${channelId.slice(0, 18)}...`,
        );
      } else {
        this._adoptBuyerCloseAuth(channelId, buyerAuth);
      }
    }

    // Anything served but not yet signed for is unclaimable — ask for the
    // catch-up auth rather than closing at a loss. Ask before waiting: the
    // buyer may not know about the spend (e.g. its NeedAuth was lost to a
    // seller restart), so without the request the wait can only time out.
    let spent = this._spent.get(channelId) ?? 0n;
    let best = this._getSettleParams(channelId);
    if (this._restartAsks.has(channelId) && (this._pendingTopUp.has(channelId) || this.isTopUpRunning(channelId))) {
      // The auth just adopted may be what the top-up was waiting for
      // (askAfterRestart): start it and stay open, declining the close below.
      this._scheduleTopUp(buyerPeerId, channelId);
    } else if (spent > best.amount) {
      const accepted = this._acceptedCumulative.get(channelId) ?? 0n;
      try {
        paymentMux.sendNeedAuth({
          channelId,
          requiredCumulativeAmount: spent.toString(),
          currentAcceptedCumulative: accepted.toString(),
          deposit: this.getReserveMax(channelId).toString(),
        });
      } catch (err) {
        debugWarn(`[SellerPayment] Failed to send catch-up NeedAuth before close: ${this._formatError(err)}`);
      }
      await this.awaitAcceptedAtLeast(channelId, spent, CLOSE_CATCH_UP_WAIT_MS);
      spent = this._spent.get(channelId) ?? 0n;
      best = this._getSettleParams(channelId);
    }
    if (spent > best.amount) {
      return reject('pending_auth', `unsigned spend outstanding (spent=${spent} signed=${best.amount})`, {
        retryAfterMs: CLOSE_RETRY_AFTER_MS,
        requiredCumulativeAmount: spent.toString(),
      });
    }

    // A stored auth whose signed metadata is still unknown cannot be submitted,
    // nor dropped for a close at the settled amount: the buyer retries.
    const repair = this._restoreSignedMetadataIfMissing(channelId);
    if (repair && !(await repair)) return rejectUnresolvedDomain();

    // The contract rejects a finalAmount at or below what is already settled
    // (InvalidAmount) and skips signature verification when they are equal, so
    // fall back to an unsigned close-at-settled when we have nothing better.
    let onChainSettled: bigint;
    try {
      onChainSettled = (await this._channelsClient.getSession(channelId)).settled;
    } catch (err) {
      debugWarn(`[SellerPayment] Could not read on-chain channel state for close: ${this._formatError(err)}`);
      return reject('close_failed', 'could not read on-chain channel state');
    }

    // Re-check after the awaits above: a request admitted while this handler
    // was verifying and waiting must finish billing before the channel closes,
    // and any spend it recorded must be signed for or the close settles short.
    // Everything from here to the submission is synchronous, so nothing can
    // land in between.
    if (this._channelStore.getActiveChannelByPeer(buyerPeerId, CHANNEL_ROLE.SELLER)?.sessionId !== channelId) {
      return reject('no_channel', 'channel was closed while the close request was being processed');
    }
    if (this.hasInFlightRequests(buyerPeerId)) {
      return reject('busy', 'a request is still being served on this channel', {
        retryAfterMs: CLOSE_RETRY_AFTER_MS,
      });
    }
    spent = this._spent.get(channelId) ?? 0n;
    best = this._getSettleParams(channelId);
    if (spent > best.amount) {
      return reject('pending_auth', `unsigned spend outstanding (spent=${spent} signed=${best.amount})`, {
        retryAfterMs: CLOSE_RETRY_AFTER_MS,
        requiredCumulativeAmount: spent.toString(),
      });
    }

    const useSignedAuth = best.sig !== '0x' && best.amount > onChainSettled;
    const finalAmount = useSignedAuth ? best.amount : onChainSettled;
    // At the settled amount the buyer's latest auth still goes along: Channels skips its
    // check, but a colony pool verifies it and pays the worker attribution it carries from
    // what earlier settlements held unattributed (a tail at the reserve ceiling).
    const sendAuth = best.sig !== '0x' && best.amount >= onChainSettled;
    const metadata = sendAuth ? best.metadata : '0x';
    const sig = sendAuth ? best.sig : '0x';

    debugLog(
      `[SellerPayment] Buyer-requested close of ${channelId.slice(0, 18)}... ` +
      `finalAmount=${finalAmount} (signed=${useSignedAuth})`,
    );
    // Share the close with every other close path. The busy check above runs
    // before several awaits, so a background close can still start in between —
    // report that transaction rather than submitting a competing one.
    const closeResult = await this._submitClose(
      channelId,
      finalAmount,
      () => this._channelsClient.close(this._signer, channelId, finalAmount, metadata, sig),
    );
    if (!closeResult.closed) {
      debugWarn(`[SellerPayment] Buyer-requested close failed for ${channelId.slice(0, 18)}...: ${this._formatError(closeResult.error)}`);
      return reject('close_failed', 'could not submit on-chain close', {
        ...(this._isRetryableTxSubmissionFailure(closeResult.error) ? { retryAfterMs: CLOSE_RETRY_AFTER_MS } : {}),
      });
    }

    this._recordClosed(channelId, closeResult.amount);
    this._forgetChannel(channelId, buyerPeerId);
    debugLog(`[SellerPayment] Channel ${channelId.slice(0, 18)}... closed on buyer request (tx=${closeResult.txHash})`);

    return {
      version: 1,
      channelId,
      status: 'closed',
      txHash: closeResult.txHash,
      finalAmount: closeResult.amount.toString(),
    };
  }

  /**
   * Verify a SpendingAuth attached to a CloseChannelRequest. Returns null when
   * the buyer attached nothing; throws with a caller-safe message when the
   * attached auth does not check out.
   */
  private async _verifyBuyerCloseAuth(
    session: StoredChannel,
    payload: CloseChannelRequestPayload,
  ): Promise<LatestAuth | null> {
    const { cumulativeAmount, metadataHash, metadata, spendingAuthSig } = payload;
    if (
      cumulativeAmount === undefined || metadataHash === undefined
      || metadata === undefined || spendingAuthSig === undefined
    ) {
      return null;
    }

    let amount: bigint;
    try {
      amount = BigInt(cumulativeAmount);
    } catch {
      throw new Error(`cumulativeAmount "${cumulativeAmount}" is not an integer`);
    }
    if (amount < 0n) throw new Error('cumulativeAmount must not be negative');

    if (keccak256(metadata).toLowerCase() !== metadataHash.toLowerCase()) {
      throw new Error('metadataHash does not match metadata');
    }
    if (!this._signedTokensWithinMetered(session.sessionId, () => signedTokens(metadata))) {
      throw new Error('signed token counts exceed what was served');
    }

    const addresses = await this._paymentAddresses();
    // Not the buyer's fault: the auth is unchecked, and the same close can be retried.
    if (!addresses) throw new ChannelsDomainUnresolvedError();
    const recovered = recoverContractSigner(
      addresses.domain,
      SPENDING_AUTH_TYPES,
      { channelId: session.sessionId, cumulativeAmount: amount, metadataHash },
      spendingAuthSig,
    );
    if (recovered === null) throw new Error('signature is not in the form the Channels contract accepts');
    if (recovered.toLowerCase() !== session.buyerEvmAddr.toLowerCase()) {
      throw new Error(`signature recovers to ${recovered}, not the channel buyer`);
    }

    return { spendingAuthSig, cumulativeAmount: amount, metadataHash, metadata };
  }

  /**
   * Take the buyer-supplied auth as our latest when it authorizes strictly more
   * than the latest auth in memory. Persisted, its amount with its signature and
   * metadata, so a crash between here and close() doesn't lose the higher claim.
   */
  private _adoptBuyerCloseAuth(channelId: string, buyerAuth: LatestAuth): void {
    const current = this._latestAuth.get(channelId);
    // At the same amount it is adopted only to carry new worker attribution (a
    // colony pool pays a tail signed at the settled amount on close): a tail
    // crediting no worker more than the latest one is an older signature, and
    // must not replace the newer one (or its usage).
    const sameAmountTail = current !== undefined && current.cumulativeAmount === buyerAuth.cumulativeAmount
      && current.metadataHash.toLowerCase() !== buyerAuth.metadataHash.toLowerCase()
      && workerTailGrows(current.metadata, buyerAuth.metadata);
    if (current && current.spendingAuthSig.length > 0 && current.cumulativeAmount >= buyerAuth.cumulativeAmount && !sameAmountTail) {
      return;
    }
    const problem = this._workerTailProblem(channelId, buyerAuth.cumulativeAmount, buyerAuth.metadata);
    if (problem) {
      debugWarn(`[SellerPayment] Ignoring close auth for ${channelId.slice(0, 18)}...: ${problem}`);
      return;
    }

    this._latestAuth.set(channelId, buyerAuth);
    const accepted = this._acceptedCumulative.get(channelId) ?? 0n;
    if (buyerAuth.cumulativeAmount > accepted) {
      this._acceptedCumulative.set(channelId, buyerAuth.cumulativeAmount);
      this._notifyAcceptedUpdate(channelId, buyerAuth.cumulativeAmount);
    }

    this._persistLatestAuth(channelId, buyerAuth, buyerAuth.cumulativeAmount.toString());

    debugLog(
      `[SellerPayment] Adopted buyer-supplied close auth for ${channelId.slice(0, 18)}... ` +
      `cumulative=${buyerAuth.cumulativeAmount} (was ${current?.cumulativeAmount ?? 0n})`,
    );
  }

  // ── CloseRequested handling ───────────────────────────────────

  /**
   * Handle a CloseRequested event for a channel this seller manages.
   * If the seller has a stored SpendingAuth, immediately close the channel
   * on-chain to claim earnings before the grace period expires.
   */
  async handleCloseRequested(channelId: string): Promise<void> {
    this._endRestartAsk(channelId);
    // A one-off create still with the provider decides what its channel earns:
    // once accepted, the held threshold auth (topUp() then reverts and the
    // channel closes with it, inside the grace period); refused, nothing.
    const held = this._heldOneOffTopUps.get(channelId);
    if (held && !held.toppingUp && (this._channelStore.getChannel(channelId)?.requestCount ?? 0) > 0) {
      debugLog(`[SellerPayment] CloseRequested for one-off channel ${channelId.slice(0, 18)}... — its create is running; closing once it is decided`);
      return;
    }
    const accepted = this._acceptedCumulative.get(channelId) ?? 0n;

    if (accepted > 0n) {
      const repair = this._restoreSignedMetadataIfMissing(channelId);
      if (repair && !(await repair)) {
        // checkTimeouts tries again on every pass while the chain shows the
        // close request, once the domain its auth was signed in is known.
        debugWarn(`[SellerPayment] Deferring close after CloseRequested for ${channelId.slice(0, 18)}...: its auth's signed metadata waits for the channels contract probe`);
        return;
      }
      const { amount, metadata, sig } = this._getSettleParams(channelId);
      debugLog(`[SellerPayment] CloseRequested for channel ${channelId.slice(0, 18)}... — closing with cumulative=${amount}`);
      const closeResult = await this._submitClose(
        channelId,
        amount,
        () => this._channelsClient.close(this._signer, channelId, amount, metadata, sig),
      );
      if (!closeResult.closed) {
        debugWarn(
          `[SellerPayment] Failed to close channel ${channelId.slice(0, 18)}... ` +
          `after CloseRequested: ${this._formatError(closeResult.error)}`,
        );
        return;
      }
      this._recordClosed(channelId, closeResult.amount);
      debugLog(`[SellerPayment] Channel ${channelId.slice(0, 18)}... closed successfully after CloseRequested`);
    } else {
      // No voucher — seller can't claim anything. Clean up locally;
      // buyer will withdraw after grace period.
      debugLog(`[SellerPayment] CloseRequested for channel ${channelId.slice(0, 18)}... — no SpendingAuth, cleaning up locally`);
      this._channelStore.updateChannelStatus(channelId, CHANNEL_STATUS.TIMEOUT);
    }

    // Clean up in-memory state, including removing the buyer from the active set
    this._forgetChannel(channelId, this._channelStore.getChannel(channelId)?.peerId ?? '');
  }

  /**
   * Poll for CloseRequested events and handle any that match active channels.
   * Returns the block number to use as the next fromBlock cursor.
   */
  async pollCloseRequested(fromBlock: number): Promise<number> {
    try {
      // Fetch block number first and pin as toBlock to avoid race:
      // if blocks are mined between the two calls, events in the gap would be missed.
      const latestBlock = await this._channelsClient.getBlockNumber();
      const events = await this._channelsClient.getCloseRequestedEvents(fromBlock, latestBlock);

      for (const event of events) {
        // Only handle channels this seller is actively tracking
        const channelId = this._trackedChannelId(event.channelId);
        if (channelId) await this.handleCloseRequested(channelId);
      }

      return latestBlock + 1;
    } catch (err) {
      debugWarn(`[SellerPayment] Failed to poll CloseRequested events: ${this._formatError(err)}`);
      return fromBlock; // Retry from same block on next poll
    }
  }

  /**
   * The spelling this seller tracks a chain-reported channel id under, or
   * null when it does not track the channel. The chain reports ids in
   * lowercase hex, while a channel is stored as the buyer first named it, and
   * a bytes32 in any hex case is the same channel on-chain.
   */
  private _trackedChannelId(chainChannelId: string): string | null {
    if (this._acceptedCumulative.has(chainChannelId)) return chainChannelId;
    const stored = this._channelStore.getChannelIgnoringCase(chainChannelId);
    if (!stored) return null;
    return this._acceptedCumulative.has(stored.sessionId) || stored.status === CHANNEL_STATUS.ACTIVE
      ? stored.sessionId
      : null;
  }

  // ── Lifecycle ─────────────────────────────────────────────────

  close(): void {
    // ChannelStore is shared with BuyerPaymentManager, closed from node.ts
  }
}

function oneOffPlanKey(buyerPeerId: string, requestId: string): string {
  return `${buyerPeerId.toLowerCase()}\n${requestId}`;
}
