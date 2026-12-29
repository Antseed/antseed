import { AbiCoder, keccak256 } from 'ethers';
import { recoverContractSigner } from './contract-signature.js';
import type { Identity } from '../p2p/identity.js';
import type { PaymentMux } from '../p2p/payment-mux.js';
import type {
  FreeUsageAuthPayload,
  FreeUsageOpenPayload,
  NeedFreeUsageAuthPayload,
} from '../types/protocol.js';
import { peerIdToAddress } from '../types/peer.js';
import { debugLog, debugWarn } from '../utils/debug.js';
import { withTimeout } from '../utils/with-timeout.js';
import { formatRpcErrorForLog } from './rpc-error-log.js';
import { FreeUsageClient } from './evm/free-usage-client.js';
import type { SellerFreeTierLimiter } from './seller-free-tier-limiter.js';
import { CLOSE_CATCH_UP_WAIT_MS } from './seller-payment-manager.js';
import {
  computeFreeUsageChannelId,
  FREE_USAGE_AUTH_TYPES,
  FREE_USAGE_METADATA_VERSION,
  FREE_USAGE_OPEN_TYPES,
  makeFreeUsageDomain,
} from './evm/signatures.js';

export interface SellerFreeUsageConfig {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  freeUsageContractAddress: string;
  chainId: number;
  recordBatchSize?: number;
  recordFlushIntervalMs?: number;
}

interface SellerFreeUsageSession {
  channelId: string;
  buyerEvmAddr: string;
  salt: string;
  deadline: number;
  acceptedSequence: bigint;
  requestedSequence: bigint;
  requestedInputTokens: bigint;
  requestedOutputTokens: bigint;
  requestedRequestCount: bigint;
  expectedUsageBySequence: Map<string, ExpectedFreeUsage>;
  /** The buyer's signed open, sent on-chain only with the first record. */
  openSig: string;
  /** Whether the channel is open on-chain; it is opened just before the first record. */
  openedOnChain: boolean;
  /** The sequence of the first request the seller answered; until then there is nothing to put on-chain. */
  firstServedSequence: bigint | null;
  pendingRecord: PendingFreeUsageRecord | null;
  recordsSinceFlush: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushPromise: Promise<void> | null;
  closeRequested: boolean;
}

interface ExpectedFreeUsage {
  cumulativeInputTokens: bigint;
  cumulativeOutputTokens: bigint;
  cumulativeRequestCount: bigint;
}

interface PendingFreeUsageRecord {
  sequence: bigint;
  metadata: string;
  deadline: bigint;
  usageSig: string;
}

const FREE_USAGE_METADATA_ABI = [
  'uint256',
  'uint256',
  'uint256',
  'uint256',
  'tuple(bytes32 serviceId,uint256 cumulativeAmount,uint256 cumulativeInputTokens,uint256 cumulativeCachedInputTokens,uint256 cumulativeOutputTokens,uint256 cumulativeRequestCount)[]',
] as const;

const DEFAULT_RECORD_BATCH_SIZE = 16;
const DEFAULT_RECORD_FLUSH_INTERVAL_MS = 15 * 60_000;
/** Margin before the channel deadline for a flush that only records or closes. */
const RECORD_DEADLINE_MARGIN_MS = 60_000;
/**
 * Margin for the first flush, which must also confirm the open before the deadline. A channel
 * with less time left than this flushes its first record at once.
 */
const OPEN_AND_RECORD_DEADLINE_MARGIN_MS = 5 * 60_000;
/**
 * How many sessions a flush of all works on at once. The wallet sends one transaction after
 * another: with all at once, every open goes out before the first record, and a stop can run
 * out of time with channels opened and nothing recorded.
 */
const FLUSH_ALL_CONCURRENCY = 12;

function normalizeTokenCount(value: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.trunc(value));
}

export class SellerFreeUsageManager {
  private readonly _signer;
  private readonly _client: FreeUsageClient;
  private readonly _domain: ReturnType<typeof makeFreeUsageDomain>;
  private readonly _sellerEvmAddr: string;
  private readonly _recordBatchSize: number;
  private readonly _recordFlushIntervalMs: number;
  private readonly _sessions = new Map<string, SellerFreeUsageSession>();
  /**
   * Sessions whose buyer disconnected with signed usage still unrecorded, by channel id, so a
   * reconnect cannot replace them. They retry until the usage is closed on-chain or expires.
   */
  private readonly _closingSessions = new Map<string, { buyerPeerId: string; session: SellerFreeUsageSession }>();
  /** Sessions a flush of all has not come to yet. */
  private readonly _flushQueue = new Set<SellerFreeUsageSession>();
  /** Set when the node stops: no flush is scheduled after the final one, so no signature is accepted either. */
  private _stopped = false;
  private _stopPromise: Promise<void> | null = null;
  private readonly _buyerLocks = new Map<string, Promise<void>>();
  /** Set by a stop with a time limit: no open, record or close is sent from then on. */
  private _flushDeadline = Infinity;

  constructor(
    identity: Identity,
    config: SellerFreeUsageConfig,
    private readonly _freeTierLimiter: SellerFreeTierLimiter | null = null,
  ) {
    this._signer = identity.wallet;
    this._sellerEvmAddr = identity.wallet.address;
    this._domain = makeFreeUsageDomain(config.chainId, config.freeUsageContractAddress);
    this._recordBatchSize = Math.max(1, Math.trunc(config.recordBatchSize ?? DEFAULT_RECORD_BATCH_SIZE));
    this._recordFlushIntervalMs = Math.max(1, Math.trunc(config.recordFlushIntervalMs ?? DEFAULT_RECORD_FLUSH_INTERVAL_MS));
    this._client = new FreeUsageClient({
      rpcUrl: config.rpcUrl,
      ...(config.fallbackRpcUrls ? { fallbackRpcUrls: config.fallbackRpcUrls } : {}),
      contractAddress: config.freeUsageContractAddress,
      evmChainId: config.chainId,
      beforeSend: () => {
        if (Date.now() >= this._flushDeadline) throw new Error('the time for the last flush is over');
      },
    });
  }

  get client(): FreeUsageClient {
    return this._client;
  }

  handleOpen(buyerPeerId: string, payload: FreeUsageOpenPayload, paymentMux: PaymentMux, remoteIp: string | null = null): void {
    const lock = (this._buyerLocks.get(buyerPeerId) ?? Promise.resolve()).then(async () => {
      await this._handleOpenInner(buyerPeerId, payload, paymentMux, remoteIp);
    });
    this._buyerLocks.set(buyerPeerId, lock.catch(() => {}));
    void lock.catch((err) => {
      debugWarn(`[SellerFreeUsage] Open failed for ${buyerPeerId.slice(0, 12)}...: ${formatRpcErrorForLog(err)}`);
    });
  }

  handleAuth(buyerPeerId: string, payload: FreeUsageAuthPayload, paymentMux: PaymentMux): void {
    const lock = (this._buyerLocks.get(buyerPeerId) ?? Promise.resolve()).then(async () => {
      await this._handleAuthInner(buyerPeerId, payload, paymentMux);
    });
    this._buyerLocks.set(buyerPeerId, lock.catch(() => {}));
    void lock.catch((err) => {
      debugWarn(`[SellerFreeUsage] UsageAuth failed for ${buyerPeerId.slice(0, 12)}...: ${formatRpcErrorForLog(err)}`);
    });
  }

  /** Whether this buyer has a free usage channel open on its current connection. */
  hasSession(buyerPeerId: string): boolean {
    return this._sessions.has(buyerPeerId);
  }

  onPeerDisconnect(buyerPeerId: string): void {
    const session = this._sessions.get(buyerPeerId);
    this._sessions.delete(buyerPeerId);
    this._buyerLocks.delete(buyerPeerId);
    if (!session) return;
    this._clearFlushTimer(session);
    session.closeRequested = true;
    if (session.pendingRecord || session.flushPromise) {
      // Keep the signed usage past the connection: a failed close retries until it expires.
      this._closingSessions.set(session.channelId.toLowerCase(), { buyerPeerId, session });
      // One still waiting for its turn in a flush of all is closed there: at once, its open would go out before the records of others.
      // Nor does a stop start another flush for one it already came to.
      if (!this._stopped && !this._flushQueue.has(session)) void this._flushPendingRecord(buyerPeerId, session);
    }
  }

  /** Shutdown drain: gives connected buyers the usual catch-up time (at most `timeoutMs`) to sign for the free usage they were asked about. */
  async drainPendingUsage(timeoutMs: number, isBuyerConnected: (peerId: string) => boolean): Promise<void> {
    const deadline = Date.now() + Math.min(CLOSE_CATCH_UP_WAIT_MS, timeoutMs);
    const unsigned = (): boolean => {
      for (const [peerId, session] of this._sessions) {
        if (session.expectedUsageBySequence.size > 0 && isBuyerConnected(peerId)) return true;
      }
      return false;
    };
    while (Date.now() < deadline && unsigned()) await new Promise((resolve) => setTimeout(resolve, 10));
  }

  /**
   * Flushes every pending record one last time and schedules no retry afterwards, so a stopped
   * node sends no further transactions. A signature that comes later is refused, not acknowledged:
   * nothing would record it. With `timeoutMs` it waits at most that long, and sends no open, record
   * or close after that; one already sent can still be mined. Later calls join the first.
   */
  stop(timeoutMs?: number): Promise<void> {
    this._stopPromise ??= this._stop(timeoutMs);
    return this._stopPromise;
  }

  private async _stop(timeoutMs?: number): Promise<void> {
    this._stopped = true;
    if (timeoutMs !== undefined) this._flushDeadline = Date.now() + timeoutMs;
    const sessions = [...this._sessions.values(), ...[...this._closingSessions.values()].map(({ session }) => session)];
    const flushed = this.flushAllPendingRecords();
    await (timeoutMs === undefined ? flushed : withTimeout(flushed, timeoutMs, 'not in time').catch(() => {
      const open = sessions.flatMap(({ channelId, pendingRecord }) => pendingRecord ? [`${channelId.slice(0, 18)}... sequence=${pendingRecord.sequence}`] : []);
      debugWarn(`[SellerFreeUsage] Stopping with free usage not recorded, or not seen mined yet: ${open.join(', ')}`);
    }));
    for (const session of this._sessions.values()) this._clearFlushTimer(session);
    for (const { session } of this._closingSessions.values()) this._clearFlushTimer(session);
    // Nothing is sent, or waited for, once this returns.
    this._flushDeadline = 0;
    this._client.stopWaiting();
    this._sessions.clear();
    this._closingSessions.clear();
    this._flushQueue.clear();
  }

  async flushAllPendingRecords(): Promise<void> {
    const sessions = [
      ...[...this._sessions.entries()].map(([buyerPeerId, session]) => ({ buyerPeerId, session })),
      ...this._closingSessions.values(),
    ];
    for (const { session } of sessions) {
      this._clearFlushTimer(session);
      this._flushQueue.add(session);
    }
    // The workers share one iterator, so each session is flushed once.
    const queue = sessions.values();
    await Promise.all(Array.from({ length: FLUSH_ALL_CONCURRENCY }, async () => {
      for (const { buyerPeerId, session } of queue) {
        this._flushQueue.delete(session);
        // One already running can predate the latest signature.
        await session.flushPromise;
        await this._flushPendingRecord(buyerPeerId, session);
      }
    }));
  }

  reportUsageRequest(
    buyerPeerId: string,
    paymentMux: PaymentMux,
    usage: { requestId?: string; inputTokens: number; outputTokens: number; service?: string; failed?: boolean },
  ): void {
    const session = this._sessions.get(buyerPeerId);
    if (!session) {
      debugWarn(`[SellerFreeUsage] Cannot request usage auth for ${buyerPeerId.slice(0, 12)}...: no free usage channel`);
      return;
    }

    const nextSequence = (session.requestedSequence > session.acceptedSequence
      ? session.requestedSequence
      : session.acceptedSequence) + 1n;
    const payload: NeedFreeUsageAuthPayload = {
      channelId: session.channelId,
      requiredSequence: nextSequence.toString(),
      currentAcceptedSequence: session.acceptedSequence.toString(),
      ...(usage.requestId ? { requestId: usage.requestId } : {}),
      inputTokens: normalizeTokenCount(usage.inputTokens).toString(),
      outputTokens: normalizeTokenCount(usage.outputTokens).toString(),
      ...(usage.service ? { service: usage.service } : {}),
    };

    try {
      paymentMux.sendNeedFreeUsageAuth(payload);
      const inputTokens = normalizeTokenCount(usage.inputTokens);
      const outputTokens = normalizeTokenCount(usage.outputTokens);
      session.requestedSequence = nextSequence;
      session.requestedInputTokens += inputTokens;
      session.requestedOutputTokens += outputTokens;
      session.requestedRequestCount += 1n;
      if (!usage.failed) session.firstServedSequence ??= nextSequence;
      session.expectedUsageBySequence.set(nextSequence.toString(), {
        cumulativeInputTokens: session.requestedInputTokens,
        cumulativeOutputTokens: session.requestedOutputTokens,
        cumulativeRequestCount: session.requestedRequestCount,
      });
      debugLog(
        `[SellerFreeUsage] NeedFreeUsageAuth sent to ${buyerPeerId.slice(0, 12)}... ` +
        `channel=${session.channelId.slice(0, 18)}... sequence=${nextSequence}`,
      );
    } catch (err) {
      debugWarn(`[SellerFreeUsage] NeedFreeUsageAuth send failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async _handleOpenInner(
    buyerPeerId: string,
    payload: FreeUsageOpenPayload,
    paymentMux: PaymentMux,
    remoteIp: string | null,
  ): Promise<void> {
    this._refuseOpenOnceStopped();
    const buyerEvmAddr = peerIdToAddress(buyerPeerId);
    const expectedChannelId = computeFreeUsageChannelId(buyerEvmAddr, this._sellerEvmAddr, payload.salt);
    if (expectedChannelId.toLowerCase() !== payload.channelId.toLowerCase()) {
      throw new Error(`channelId mismatch expected=${expectedChannelId} got=${payload.channelId}`);
    }
    if (payload.deadline <= Math.floor(Date.now() / 1000)) {
      throw new Error('free usage open expired');
    }

    const recovered = recoverContractSigner(
      this._domain,
      FREE_USAGE_OPEN_TYPES,
      { channelId: payload.channelId, deadline: BigInt(payload.deadline) },
      payload.openSig,
    );
    if (recovered?.toLowerCase() !== buyerEvmAddr.toLowerCase()) {
      throw new Error(`invalid FreeUsageOpen signer recovered=${recovered} expected=${buyerEvmAddr}`);
    }

    // Check inside the buyer lock. Opening does not consume quota; the
    // inference handler accounts for requests.
    // Storage errors propagate so admission fails closed without an open/ack.
    // The open carries the buyer's delegations, so delegated stake counts
    // before the first request; an older buyer's open falls back to those
    // remembered from its requests.
    const standing = (await this._freeTierLimiter?.resolveStanding(buyerPeerId, payload.freeTierDelegations)) ?? null;
    this._refuseOpenOnceStopped();
    const admission = this._freeTierLimiter?.check({ buyerPeerId, remoteIp, standing });
    if (admission && !admission.allowed) {
      throw new Error(
        `free_tier_exhausted: limitedBy=${admission.limitedBy} ` +
        `ip=${admission.remoteIp ?? 'unknown'} retryAfterMs=${admission.retryAfterMs}`,
      );
    }

    // The channel is opened on-chain only when the first signed usage is
    // recorded, so an open that is never followed by served usage costs the
    // seller no gas. Opening on arrival let anyone drain a seller's gas with
    // fresh keys, since an open consumes no quota.
    const session: SellerFreeUsageSession = {
      channelId: payload.channelId,
      buyerEvmAddr,
      salt: payload.salt,
      deadline: payload.deadline,
      acceptedSequence: 0n,
      requestedSequence: 0n,
      requestedInputTokens: 0n,
      requestedOutputTokens: 0n,
      requestedRequestCount: 0n,
      expectedUsageBySequence: new Map(),
      openSig: payload.openSig,
      openedOnChain: false,
      firstServedSequence: null,
      pendingRecord: null,
      recordsSinceFlush: 0,
      flushTimer: null,
      flushPromise: null,
      closeRequested: false,
    };
    this._sessions.set(buyerPeerId, session);

    paymentMux.sendFreeUsageAck({ channelId: payload.channelId, acceptedSequence: '0' });
    debugLog(`[SellerFreeUsage] Open accepted channel=${payload.channelId.slice(0, 18)}... (on-chain with the first record)`);
  }

  /** As for a late signature: a channel opened during the last flush could never record anything. */
  private _refuseOpenOnceStopped(): void {
    if (this._stopped) throw new Error('the seller has stopped recording, no free usage channel is opened');
  }

  /**
   * Opens the session's channel on-chain once. Only the flush calls it, and `flushPromise`
   * serializes flushes; a failed open leaves the flag unset, so the next flush retries it.
   */
  private async _ensureOpenedOnChain(session: SellerFreeUsageSession): Promise<void> {
    if (session.openedOnChain) return;
    try {
      await this._client.open(this._signer, session.buyerEvmAddr, session.salt, BigInt(session.deadline), session.openSig);
      debugLog(`[SellerFreeUsage] Open reported on-chain channel=${session.channelId.slice(0, 18)}...`);
    } catch (err) {
      if (Date.now() >= this._flushDeadline) throw err;
      // An earlier open may have landed without its receipt reaching us.
      const existing = await this._tryGetExistingSession(session.channelId);
      const alreadyOpen = existing
        && existing.status === 1
        && existing.buyer.toLowerCase() === session.buyerEvmAddr.toLowerCase()
        && existing.seller.toLowerCase() === this._sellerEvmAddr.toLowerCase();
      if (!alreadyOpen) throw err;
    }
    session.openedOnChain = true;
  }

  private async _handleAuthInner(
    buyerPeerId: string,
    payload: FreeUsageAuthPayload,
    paymentMux: PaymentMux,
  ): Promise<void> {
    const session = this._sessions.get(buyerPeerId);
    if (!session || session.channelId.toLowerCase() !== payload.channelId.toLowerCase()) {
      throw new Error(`unknown free usage channel ${payload.channelId}`);
    }

    const sequence = BigInt(payload.sequence);
    if (sequence <= session.acceptedSequence) {
      paymentMux.sendFreeUsageAck({
        channelId: payload.channelId,
        acceptedSequence: session.acceptedSequence.toString(),
      });
      return;
    }
    if (this._stopped) throw new Error(`the seller has stopped recording, sequence ${sequence} is not accepted`);

    const metadataHash = keccak256(payload.metadata);
    if (metadataHash.toLowerCase() !== payload.metadataHash.toLowerCase()) {
      throw new Error('metadataHash mismatch');
    }
    const sequenceKey = sequence.toString();
    const expectedUsage = session.expectedUsageBySequence.get(sequenceKey);
    if (!expectedUsage) {
      throw new Error(`unexpected free usage sequence ${sequence}`);
    }
    // The seller enforces aggregate counters it measured; per-service tuples
    // remain buyer-attributed audit metadata.
    const signedUsage = this._decodeFreeUsageMetadata(payload.metadata);
    const payloadInputTokens = BigInt(payload.cumulativeInputTokens);
    const payloadOutputTokens = BigInt(payload.cumulativeOutputTokens);
    if (
      payloadInputTokens !== signedUsage.cumulativeInputTokens
      || payloadOutputTokens !== signedUsage.cumulativeOutputTokens
      || signedUsage.cumulativeInputTokens !== expectedUsage.cumulativeInputTokens
      || signedUsage.cumulativeOutputTokens !== expectedUsage.cumulativeOutputTokens
      || signedUsage.cumulativeRequestCount !== expectedUsage.cumulativeRequestCount
    ) {
      throw new Error(
        `free usage totals mismatch sequence=${sequence} ` +
        `expected(in=${expectedUsage.cumulativeInputTokens},out=${expectedUsage.cumulativeOutputTokens},requests=${expectedUsage.cumulativeRequestCount}) ` +
        `got(in=${signedUsage.cumulativeInputTokens},out=${signedUsage.cumulativeOutputTokens},requests=${signedUsage.cumulativeRequestCount})`,
      );
    }
    const recovered = recoverContractSigner(
      this._domain,
      FREE_USAGE_AUTH_TYPES,
      {
        channelId: payload.channelId,
        sequence,
        metadataHash: payload.metadataHash,
        deadline: BigInt(payload.deadline),
      },
      payload.usageSig,
    );
    if (recovered?.toLowerCase() !== session.buyerEvmAddr.toLowerCase()) {
      throw new Error(`invalid FreeUsageAuth signer recovered=${recovered} expected=${session.buyerEvmAddr}`);
    }

    session.pendingRecord = {
      sequence,
      metadata: payload.metadata,
      deadline: BigInt(payload.deadline),
      usageSig: payload.usageSig,
    };
    session.recordsSinceFlush += 1;
    session.acceptedSequence = sequence;
    for (const key of session.expectedUsageBySequence.keys()) {
      if (BigInt(key) <= sequence) session.expectedUsageBySequence.delete(key);
    }
    paymentMux.sendFreeUsageAck({
      channelId: payload.channelId,
      acceptedSequence: sequence.toString(),
    });
    this._scheduleRecordFlush(buyerPeerId, session);
    debugLog(
      `[SellerFreeUsage] Usage auth accepted channel=${payload.channelId.slice(0, 18)}... ` +
      `sequence=${sequence}`,
    );
  }

  private _scheduleRecordFlush(
    buyerPeerId: string,
    session: SellerFreeUsageSession,
    opts: { retry?: boolean } = {},
  ): void {
    if (!session.pendingRecord || session.flushPromise || this._stopped) return;
    if (opts.retry && session.deadline * 1000 <= Date.now()) {
      // The contract rejects records after the channel deadline, so retrying can never succeed.
      debugWarn(
        `[SellerFreeUsage] Dropping unrecorded usage for ${buyerPeerId.slice(0, 12)}... ` +
        `channel=${session.channelId.slice(0, 18)}... sequence=${session.pendingRecord.sequence}: channel expired`,
      );
      session.pendingRecord = null;
      session.recordsSinceFlush = 0;
      this._releaseClosingSession(session);
      return;
    }
    if (!opts.retry && session.recordsSinceFlush >= this._recordBatchSize) {
      this._clearFlushTimer(session);
      void this._flushPendingRecord(buyerPeerId, session);
      return;
    }
    if (session.flushTimer) return;
    // Records revert on-chain after the channel deadline, so never wait past it. The first
    // flush also has to confirm the open, so it starts earlier.
    const marginMs = session.openedOnChain ? RECORD_DEADLINE_MARGIN_MS : OPEN_AND_RECORD_DEADLINE_MARGIN_MS;
    const untilDeadlineMs = session.deadline * 1000 - Date.now() - marginMs;
    const delayMs = Math.min(this._recordFlushIntervalMs, Math.max(1_000, untilDeadlineMs));
    session.flushTimer = setTimeout(() => {
      session.flushTimer = null;
      void this._flushPendingRecord(buyerPeerId, session);
    }, delayMs);
    (session.flushTimer as { unref?: () => void }).unref?.();
  }

  private _clearFlushTimer(session: SellerFreeUsageSession): void {
    if (!session.flushTimer) return;
    clearTimeout(session.flushTimer);
    session.flushTimer = null;
  }

  private _flushPendingRecord(buyerPeerId: string, session: SellerFreeUsageSession): Promise<void> {
    if (!session.pendingRecord) return Promise.resolve();
    if (session.flushPromise) return session.flushPromise;
    if (Date.now() >= this._flushDeadline) return Promise.resolve();

    let promise!: Promise<void>;
    promise = (async () => {
      const flushed = await this._doFlushPendingRecord(buyerPeerId, session);
      if (session.flushPromise === promise) {
        session.flushPromise = null;
      }
      if (!session.pendingRecord) {
        this._releaseClosingSession(session);
      } else {
        // A disconnected buyer's usage that failed to close keeps retrying until it expires.
        this._scheduleRecordFlush(buyerPeerId, session, flushed ? {} : { retry: true });
      }
    })();
    session.flushPromise = promise;
    return promise;
  }

  private async _doFlushPendingRecord(
    buyerPeerId: string,
    session: SellerFreeUsageSession,
  ): Promise<boolean> {
    let record = session.pendingRecord;
    if (!record) return true;

    this._clearFlushTimer(session);
    if (!session.openedOnChain && (session.firstServedSequence === null || session.firstServedSequence > record.sequence)) {
      // Every request so far failed, so nothing was served and it is not worth a channel on-chain.
      // Usage is cumulative: the first served request's record opens the channel and carries these too.
      session.pendingRecord = null;
      session.recordsSinceFlush = 0;
      return true;
    }
    try {
      await this._ensureOpenedOnChain(session);
      if (Date.now() >= this._flushDeadline) return false;
      // Usage accepted while the open was confirming is newer than the record read above.
      record = session.pendingRecord ?? record;
      let written = false;
      if (!session.closeRequested) {
        await this._client.record(
          this._signer,
          session.channelId,
          record.sequence,
          record.metadata,
          record.deadline,
          record.usageSig,
        );
        written = true;
      }
      if (session.closeRequested && Date.now() < this._flushDeadline) {
        // Closing is final, so it carries the latest usage the seller accepted, even if that
        // arrived while an earlier transaction was confirming.
        record = session.pendingRecord ?? record;
        await this._client.close(
          this._signer,
          session.channelId,
          record.sequence,
          record.metadata,
          record.deadline,
          record.usageSig,
        );
        written = true;
      }
      // The time ran out between the two checks of it.
      if (!written) return false;
      const pending = session.pendingRecord;
      if (!pending || pending.sequence <= record.sequence) {
        session.pendingRecord = null;
        session.recordsSinceFlush = 0;
      } else {
        const delta = pending.sequence - record.sequence;
        session.recordsSinceFlush = Number(delta > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : delta);
      }
      debugLog(
        `[SellerFreeUsage] Usage ${session.closeRequested ? 'closed' : 'reported'} on-chain channel=${session.channelId.slice(0, 18)}... ` +
        `sequence=${record.sequence}`,
      );
      return true;
    } catch (err) {
      debugWarn(
        `[SellerFreeUsage] Deferred record failed for ${buyerPeerId.slice(0, 12)}... ` +
        `channel=${session.channelId.slice(0, 18)}... sequence=${record.sequence}: ` +
        `${formatRpcErrorForLog(err)}`,
      );
      return false;
    }
  }

  private _releaseClosingSession(session: SellerFreeUsageSession): void {
    const key = session.channelId.toLowerCase();
    if (this._closingSessions.get(key)?.session === session) this._closingSessions.delete(key);
  }

  private async _tryGetExistingSession(channelId: string) {
    try {
      return await this._client.getSession(channelId);
    } catch {
      return null;
    }
  }

  private _decodeFreeUsageMetadata(metadata: string): ExpectedFreeUsage {
    const [version, inputTokens, outputTokens, requestCount] = AbiCoder.defaultAbiCoder().decode(
      FREE_USAGE_METADATA_ABI,
      metadata,
    );
    if (BigInt(version) !== FREE_USAGE_METADATA_VERSION) {
      throw new Error(`unsupported free usage metadata version ${version}`);
    }
    return {
      cumulativeInputTokens: BigInt(inputTokens),
      cumulativeOutputTokens: BigInt(outputTokens),
      cumulativeRequestCount: BigInt(requestCount),
    };
  }
}
