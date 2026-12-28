import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runMigrations } from '../storage/migrate.js';
import { channelMigrations } from '../storage/migrations/channels/index.js';
import type { SpendingAuthMetadata, SpendingAuthServiceMetadata } from './evm/signatures.js';
import type { ReceiptAnchor, StoredInferenceReceipt } from './seller-receipt-ledger.js';

// Channel constants/types + BuyerChannelStore interface moved to @antseed/buyer-core.
export {
  CHANNEL_STATUS,
  CHANNEL_KIND,
  CHANNEL_ROLE,
  type ChannelStatus,
  type ChannelKind,
  type ChannelRole,
  type StoredChannel,
  type StoredChannelServiceTotal,
  type BuyerChannelStore,
} from '@antseed/buyer-core/channel-store-types';
import {
  CHANNEL_STATUS,
  CHANNEL_KIND,
  CHANNEL_ROLE,
  type ChannelStatus,
  type ChannelKind,
  type ChannelRole,
  type StoredChannel,
  type StoredChannelServiceTotal,
} from '@antseed/buyer-core/channel-store-types';

export interface StoredReceipt {
  id?: number;
  sessionId: string;
  runningTotal: string;       // bigint as string
  requestCount: number;
  responseHash: string;
  sellerSig: string;
  buyerAckSig: string | null;
  createdAt: number;
}

/** Per-service usage aggregated across all of a buyer's channels (paid + free).
    `serviceId` is the keccak hash of the service name (see getServiceMetadataId). */
export interface BuyerServiceUsageTotal {
  serviceId: string;
  amountUsdc: string; // bigint as string (base units)
  inputTokens: string; // bigint as string
  cachedInputTokens: string; // bigint as string
  /** Includes OUTPUT_IMAGE_TOKEN_EQUIVALENT credits for generated images. */
  outputTokens: string; // bigint as string
  outputImages: string; // bigint as string
  videoGenerations: string; // bigint as string
  videoSeconds: string; // bigint as string
  inputCharacters: string; // bigint as string
  requestCount: number;
}

/** A channel that ended, for its listener to handle (see `SellerPaymentConfig.onChannelEnded`). */
export interface EndedChannelNotice {
  sessionId: string;
  /** The AntseedChannels contract the channel was on, or null when that was not recorded. */
  channelsAddress: string | null;
  /** The colony pool contract holding what the channel settled, as known when it ended; null for none. */
  poolAddress: string | null;
  /** Attempts to handle it that failed so far. */
  failures: number;
}

interface EndedNoticeRow {
  session_id: string;
  channels_address: string | null;
  pool_address: string | null;
  failures: number;
}

function rowToEndedNotice(row: EndedNoticeRow): EndedChannelNotice {
  return { sessionId: row.session_id, channelsAddress: row.channels_address, poolAddress: row.pool_address, failures: row.failures };
}

export class ChannelStore {
  private _db: Database.Database;

  // ── Cached prepared statements (compiled once, reused every call) ──
  /** Cached transaction function for updateDeliveredAndInsertReceipt (compiled once). */
  private readonly _updateDeliveredAndInsertReceiptTxn: (
    sessionId: string,
    tokens: string,
    requestCount: number,
    receipt: Omit<StoredReceipt, 'id'>,
  ) => void;
  private readonly _replaceServiceTotalsTxn: (sessionId: string, totals: StoredChannelServiceTotal[]) => void;
  private readonly _commitAuthorizationTxn: (channel: StoredChannel, totals: StoredChannelServiceTotal[]) => void;
  private readonly _endChannelWithNoticeTxn: (
    sessionId: string,
    status: ChannelStatus,
    settledAmount: string | undefined,
    poolAddress: string | null,
  ) => EndedChannelNotice;

  private readonly _stmts: {
    upsert: Database.Statement;
    getById: Database.Statement;
    getByIdIgnoringCase: Database.Statement;
    getActiveByPeer: Database.Statement;
    getOneOffByRequest: Database.Statement;
    getUnpaidOneOffChannels: Database.Statement;
    getActiveByPeerAndBuyer: Database.Statement;
    getLatestByPeer: Database.Statement;
    getFirstCreatedByPeer: Database.Statement;
    getLatestByPeerAndBuyer: Database.Statement;
    updateStatusWithAmount: Database.Statement;
    updateStatus: Database.Statement;
    updateTokens: Database.Statement;
    getMaxNonce: Database.Statement;
    listAll: Database.Statement;
    getTimedOut: Database.Statement;
    getUnsettledByStatus: Database.Statement;
    addEndedNotice: Database.Statement;
    getEndedNotice: Database.Statement;
    removeEndedNotice: Database.Statement;
    deferEndedNotice: Database.Statement;
    getDueEndedNotices: Database.Statement;
    countEndedNotices: Database.Statement;
    addChannelWorker: Database.Statement;
    getChannelWorkers: Database.Statement;
    addInferenceReceipt: Database.Statement;
    getInferenceReceipts: Database.Statement;
    dropInferenceReceipts: Database.Statement;
    getInferenceReceiptAnchor: Database.Statement;
    setInferenceReceiptAnchor: Database.Statement;
    insertReceipt: Database.Statement;
    getReceipts: Database.Statement;
    updateReceiptAck: Database.Statement;
    getActiveChannels: Database.Statement;
    getUnresolvedPeerIds: Database.Statement;
    getActiveChannelsByBuyer: Database.Statement;
    getBuyerPaymentChannelsByStatus: Database.Statement;
    getTotalsByPeerAndBuyer: Database.Statement;
    deleteServiceTotals: Database.Statement;
    insertServiceTotal: Database.Statement;
    getServiceTotals: Database.Statement;
  };

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this._db = new Database(join(dataDir, 'sessions.db'));
    this._db.pragma('journal_mode = WAL');
    runMigrations(this._db, channelMigrations);
    this._stmts = this._prepareStatements();
    this._updateDeliveredAndInsertReceiptTxn = this._db.transaction(
      (sessionId: string, tokens: string, requestCount: number, receipt: Omit<StoredReceipt, 'id'>) => {
        this.updateTokensDelivered(sessionId, tokens, requestCount);
        this.insertReceipt(receipt);
      },
    );
    const replaceServiceTotals = (sessionId: string, totals: StoredChannelServiceTotal[]) => {
      this._stmts.deleteServiceTotals.run(sessionId);
      for (const total of totals) {
        this._stmts.insertServiceTotal.run({
          sessionId: total.sessionId,
          serviceId: total.serviceId,
          cumulativeAmount: total.cumulativeAmount,
          cumulativeInputTokens: total.cumulativeInputTokens,
          cumulativeCachedInputTokens: total.cumulativeCachedInputTokens,
          cumulativeOutputTokens: total.cumulativeOutputTokens,
          cumulativeRequestCount: total.cumulativeRequestCount,
          cumulativeOutputImages: total.cumulativeOutputImages ?? '0',
          cumulativeVideoGenerations: total.cumulativeVideoGenerations ?? '0',
          cumulativeVideoSeconds: total.cumulativeVideoSeconds ?? '0',
          cumulativeInputCharacters: total.cumulativeInputCharacters ?? '0',
          updatedAt: total.updatedAt,
        });
      }
    };
    this._replaceServiceTotalsTxn = this._db.transaction(replaceServiceTotals);
    this._commitAuthorizationTxn = this._db.transaction(
      (channel: StoredChannel, totals: StoredChannelServiceTotal[]) => {
        this.upsertChannel(channel);
        replaceServiceTotals(channel.sessionId, totals);
      },
    );
    this._endChannelWithNoticeTxn = this._db.transaction(
      (sessionId: string, status: ChannelStatus, settledAmount: string | undefined, poolAddress: string | null) => {
        this.updateChannelStatus(sessionId, status, settledAmount);
        return this.addEndedChannelNotice(sessionId, this.getChannel(sessionId)?.channelsAddress ?? null, poolAddress);
      },
    );
  }

  private _prepareStatements() {
    return {
      upsert: this._db.prepare(`
        INSERT INTO payment_channels (
          session_id, peer_id, role, channel_kind, seller_evm_addr, buyer_evm_addr,
          nonce, auth_max, deadline, previous_session_id, previous_consumption,
          tokens_delivered, request_count, reserved_at, settled_at, settled_amount,
          status, latest_buyer_sig, latest_metadata_auth_sig, latest_metadata,
          created_at, updated_at, payment_recovery, one_off_request_id
        ) VALUES (
          @sessionId, @peerId, @role, @channelKind, @sellerEvmAddr, @buyerEvmAddr,
          @nonce, @authMax, @deadline, @previousSessionId, @previousConsumption,
          @tokensDelivered, @requestCount, @reservedAt, @settledAt, @settledAmount,
          @status, @latestBuyerSig, @latestSpendingAuthSig, @latestMetadata,
          @createdAt, @updatedAt, @paymentRecovery, @oneOffRequestId
        )
        ON CONFLICT(session_id) DO UPDATE SET
          channel_kind = @channelKind,
          auth_max = @authMax,
          deadline = @deadline,
          previous_consumption = @previousConsumption,
          tokens_delivered = @tokensDelivered,
          request_count = @requestCount,
          settled_at = @settledAt,
          settled_amount = @settledAmount,
          status = @status,
          latest_buyer_sig = @latestBuyerSig,
          latest_metadata_auth_sig = @latestSpendingAuthSig,
          latest_metadata = @latestMetadata,
          payment_recovery = @paymentRecovery,
          updated_at = @updatedAt
      `),
      getById: this._db.prepare(
        'SELECT * FROM payment_channels WHERE session_id = ?',
      ),
      getByIdIgnoringCase: this._db.prepare(
        'SELECT * FROM payment_channels WHERE session_id = ? COLLATE NOCASE',
      ),
      getOneOffByRequest: this._db.prepare(
        "SELECT * FROM payment_channels WHERE peer_id = ? AND role = ? AND one_off_request_id = ? AND channel_kind = 'one_off' ORDER BY created_at DESC LIMIT 1",
      ),
      // A channel's end time is when its settlement was recorded, else when it was reserved: both are written once.
      getUnpaidOneOffChannels: this._db.prepare(`
        SELECT COUNT(*) AS count, MAX(COALESCE(settled_at, reserved_at)) AS lastEndedAt
        FROM payment_channels
        WHERE peer_id = @peerId AND role = @role AND channel_kind = 'one_off' AND status <> 'active'
          AND CAST(COALESCE(settled_amount, '0') AS INTEGER) < @minEarned
          AND COALESCE(settled_at, reserved_at) > MAX(@since, COALESCE((
            SELECT MAX(settled_at) FROM payment_channels
            WHERE peer_id = @peerId AND role = @role AND channel_kind = 'one_off' AND status = 'settled'
              AND CAST(tokens_delivered AS INTEGER) > 0
              AND CAST(settled_amount AS INTEGER) >= CAST(tokens_delivered AS INTEGER)
          ), 0))
      `),
      getActiveByPeer: this._db.prepare(
        'SELECT * FROM payment_channels WHERE peer_id = ? AND role = ? AND channel_kind = ? AND status = ? ORDER BY created_at DESC LIMIT 1',
      ),
      getActiveByPeerAndBuyer: this._db.prepare(
        'SELECT * FROM payment_channels WHERE peer_id = ? AND role = ? AND buyer_evm_addr = ? AND channel_kind = ? AND status = ? ORDER BY created_at DESC LIMIT 1',
      ),
      getLatestByPeer: this._db.prepare(
        'SELECT * FROM payment_channels WHERE peer_id = ? AND role = ? AND channel_kind = ? ORDER BY created_at DESC LIMIT 1',
      ),
      getFirstCreatedByPeer: this._db.prepare(
        'SELECT MIN(created_at) AS first FROM payment_channels WHERE peer_id = ? AND role = ?',
      ),
      getLatestByPeerAndBuyer: this._db.prepare(
        'SELECT * FROM payment_channels WHERE peer_id = ? AND role = ? AND buyer_evm_addr = ? AND channel_kind = ? ORDER BY created_at DESC LIMIT 1',
      ),
      updateStatusWithAmount: this._db.prepare(
        'UPDATE payment_channels SET status = ?, settled_at = ?, settled_amount = ?, updated_at = ? WHERE session_id = ?',
      ),
      updateStatus: this._db.prepare(
        'UPDATE payment_channels SET status = ?, updated_at = ? WHERE session_id = ?',
      ),
      updateTokens: this._db.prepare(
        'UPDATE payment_channels SET tokens_delivered = ?, request_count = ?, updated_at = ? WHERE session_id = ?',
      ),
      getMaxNonce: this._db.prepare(
        'SELECT MAX(nonce) as max_nonce FROM payment_channels WHERE role = ?',
      ),
      listAll: this._db.prepare(
        'SELECT * FROM payment_channels WHERE channel_kind = ? ORDER BY updated_at DESC LIMIT ?',
      ),
      getTimedOut: this._db.prepare(
        'SELECT * FROM payment_channels WHERE channel_kind = ? AND status = ? AND updated_at < ? ORDER BY updated_at LIMIT 100',
      ),
      getUnsettledByStatus: this._db.prepare(
        'SELECT * FROM payment_channels WHERE role = ? AND status = ? AND settled_at IS NULL ORDER BY updated_at LIMIT ?',
      ),
      addEndedNotice: this._db.prepare(
        'INSERT OR IGNORE INTO ended_channel_notices (session_id, channels_address, pool_address, created_at) VALUES (?, ?, ?, ?)',
      ),
      getEndedNotice: this._db.prepare(
        'SELECT session_id, channels_address, pool_address, failures FROM ended_channel_notices WHERE session_id = ?',
      ),
      removeEndedNotice: this._db.prepare('DELETE FROM ended_channel_notices WHERE session_id = ?'),
      deferEndedNotice: this._db.prepare(
        'UPDATE ended_channel_notices SET failures = ?, not_before = ? WHERE session_id = ?',
      ),
      getDueEndedNotices: this._db.prepare(
        'SELECT session_id, channels_address, pool_address, failures FROM ended_channel_notices WHERE not_before <= ? ORDER BY not_before, created_at LIMIT ?',
      ),
      countEndedNotices: this._db.prepare('SELECT COUNT(*) AS count FROM ended_channel_notices'),
      addChannelWorker: this._db.prepare(
        'INSERT OR IGNORE INTO payment_channel_workers (session_id, worker) VALUES (?, ?)',
      ),
      getChannelWorkers: this._db.prepare(
        'SELECT worker FROM payment_channel_workers WHERE session_id = ? ORDER BY worker',
      ),
      addInferenceReceipt: this._db.prepare(`
        INSERT INTO inference_receipts (
          session_id, idx, request_id, worker, request_hash, response_hash,
          cost, cumulative_amount, served_at, signature, created_at
        ) VALUES (
          @sessionId, @index, @requestId, @worker, @requestHash, @responseHash,
          @cost, @cumulativeAmount, @servedAt, @signature, @createdAt
        )
      `),
      getInferenceReceipts: this._db.prepare(
        'SELECT * FROM inference_receipts WHERE session_id = ? AND idx BETWEEN ? AND ? ORDER BY idx',
      ),
      dropInferenceReceipts: this._db.prepare(
        `DELETE FROM inference_receipts WHERE session_id = @sessionId AND idx >= @fromIndex
           AND idx > COALESCE((SELECT receipt_count FROM inference_receipt_anchors WHERE session_id = @sessionId), 0)`,
      ),
      getInferenceReceiptAnchor: this._db.prepare(
        'SELECT * FROM inference_receipt_anchors WHERE session_id = ?',
      ),
      setInferenceReceiptAnchor: this._db.prepare(`
        INSERT INTO inference_receipt_anchors (session_id, receipt_count, cumulative_amount, metadata, buyer_signature, frontier, updated_at)
        VALUES (@sessionId, @receiptCount, @cumulativeAmount, @metadata, @buyerSignature, @frontier, @updatedAt)
        ON CONFLICT(session_id) DO UPDATE SET
          receipt_count = excluded.receipt_count,
          cumulative_amount = excluded.cumulative_amount,
          metadata = excluded.metadata,
          buyer_signature = excluded.buyer_signature,
          frontier = excluded.frontier,
          updated_at = excluded.updated_at
      `),
      insertReceipt: this._db.prepare(`
        INSERT INTO payment_receipts (
          session_id, running_total, request_count, response_hash,
          seller_sig, buyer_ack_sig, created_at
        ) VALUES (
          @sessionId, @runningTotal, @requestCount, @responseHash,
          @sellerSig, @buyerAckSig, @createdAt
        )
      `),
      getReceipts: this._db.prepare(
        'SELECT * FROM payment_receipts WHERE session_id = ? ORDER BY created_at',
      ),
      updateReceiptAck: this._db.prepare(
        'UPDATE payment_receipts SET buyer_ack_sig = ? WHERE session_id = ? AND running_total = ? AND request_count = ?',
      ),
      getActiveChannels: this._db.prepare(
        'SELECT * FROM payment_channels WHERE role = ? AND channel_kind = ? AND status = ? ORDER BY created_at DESC',
      ),
      getUnresolvedPeerIds: this._db.prepare(
        'SELECT DISTINCT peer_id FROM payment_channels WHERE role = ? AND (status = ? OR (status = ? AND settled_at IS NULL))',
      ),
      getBuyerPaymentChannelsByStatus: this._db.prepare(
        'SELECT * FROM payment_channels WHERE role = ? AND buyer_evm_addr = ? AND status = ? AND channel_kind IN (?, ?) ORDER BY created_at DESC',
      ),
      getActiveChannelsByBuyer: this._db.prepare(
        'SELECT * FROM payment_channels WHERE role = ? AND buyer_evm_addr = ? AND channel_kind = ? AND status = ? ORDER BY created_at DESC',
      ),
      getTotalsByPeerAndBuyer: this._db.prepare(`
        SELECT
          COUNT(*) as total_sessions,
          COALESCE(SUM(request_count), 0) as total_requests,
          COALESCE(SUM(CAST(tokens_delivered AS INTEGER)), 0) as total_input_tokens,
          COALESCE(SUM(CAST(previous_consumption AS INTEGER)), 0) as total_output_tokens,
          COALESCE(SUM(CAST(auth_max AS INTEGER)), 0) as total_authorized,
          MIN(reserved_at) as first_session_at,
          MAX(updated_at) as last_session_at
        FROM payment_channels
        WHERE peer_id = ? AND role = ? AND buyer_evm_addr = ? AND channel_kind = ?
      `),
      deleteServiceTotals: this._db.prepare(
        'DELETE FROM payment_channel_service_totals WHERE session_id = ?',
      ),
      insertServiceTotal: this._db.prepare(`
        INSERT INTO payment_channel_service_totals (
          session_id, service_id, cumulative_amount, cumulative_input_tokens,
          cumulative_cached_input_tokens, cumulative_output_tokens,
          cumulative_request_count, cumulative_output_images,
          cumulative_video_generations, cumulative_video_seconds,
          cumulative_input_characters, updated_at
        ) VALUES (
          @sessionId, @serviceId, @cumulativeAmount, @cumulativeInputTokens,
          @cumulativeCachedInputTokens, @cumulativeOutputTokens,
          @cumulativeRequestCount, @cumulativeOutputImages,
          @cumulativeVideoGenerations, @cumulativeVideoSeconds,
          @cumulativeInputCharacters, @updatedAt
        )
      `),
      getServiceTotals: this._db.prepare(
        'SELECT * FROM payment_channel_service_totals WHERE session_id = ? ORDER BY service_id',
      ),
    };
  }

  // ── Channel CRUD ──────────────────────────────────────────────

  upsertChannel(channel: StoredChannel): void {
    this._stmts.upsert.run({
      sessionId: channel.sessionId,
      peerId: channel.peerId,
      role: channel.role,
      channelKind: channel.channelKind ?? CHANNEL_KIND.PAID,
      sellerEvmAddr: channel.sellerEvmAddr,
      buyerEvmAddr: channel.buyerEvmAddr,
      nonce: channel.nonce,
      authMax: channel.authMax,
      deadline: channel.deadline,
      previousSessionId: channel.previousSessionId,
      previousConsumption: channel.previousConsumption,
      tokensDelivered: channel.tokensDelivered,
      requestCount: channel.requestCount,
      reservedAt: channel.reservedAt,
      settledAt: channel.settledAt,
      settledAmount: channel.settledAmount,
      status: channel.status,
      latestBuyerSig: channel.latestBuyerSig ?? null,
      latestSpendingAuthSig: channel.latestSpendingAuthSig ?? null,
      latestMetadata: channel.latestMetadata ?? null,
      paymentRecovery: JSON.stringify({
        reserveSalt: channel.reserveSalt,
        initialReserveAmount: channel.initialReserveAmount,
        reserveMaxAmount: channel.reserveMaxAmount,
        latestReserveAuthSig: channel.latestReserveAuthSig,
        latestReserveDeadline: channel.latestReserveDeadline,
        reserveAuthPending: channel.reserveAuthPending,
        confirmedReserveAmount: channel.confirmedReserveAmount,
        oneOffVideoJob: channel.oneOffVideoJob,
        workerCreditDue: channel.workerCreditDue,
        channelsAddress: channel.channelsAddress,
      }),
      oneOffRequestId: channel.oneOffRequestId ?? null,
      createdAt: channel.createdAt,
      updatedAt: channel.updatedAt,
    });
  }

  getChannel(sessionId: string): StoredChannel | null {
    const row = this._stmts.getById.get(sessionId) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  /** The channel with this id, however its hex digits are cased. The exact spelling wins when it is stored. */
  getChannelIgnoringCase(sessionId: string): StoredChannel | null {
    const exact = this.getChannel(sessionId);
    if (exact) return exact;
    const row = this._stmts.getByIdIgnoringCase.get(sessionId) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  getOneOffChannelByRequest(peerId: string, role: ChannelRole, requestId: string): StoredChannel | null {
    const row = this._stmts.getOneOffByRequest.get(peerId, role, requestId) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  /**
   * A peer's one-off channels that ended after `since`, and after its last
   * delivered video paid in full, having earned less than `minEarned`.
   */
  getUnpaidOneOffChannels(peerId: string, role: ChannelRole, since: number, minEarned: number): { count: number; lastEndedAt: number } {
    const row = this._stmts.getUnpaidOneOffChannels.get({ peerId, role, since, minEarned }) as { count: number; lastEndedAt: number | null };
    return { count: row.count, lastEndedAt: row.lastEndedAt ?? 0 };
  }

  getActiveChannelByPeer(peerId: string, role: ChannelRole, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel | null {
    const row = this._stmts.getActiveByPeer.get(peerId, role, channelKind, CHANNEL_STATUS.ACTIVE) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  getActiveChannelByPeerAndBuyer(peerId: string, role: ChannelRole, buyerEvmAddr: string, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel | null {
    const row = this._stmts.getActiveByPeerAndBuyer.get(
      peerId,
      role,
      buyerEvmAddr,
      channelKind,
      CHANNEL_STATUS.ACTIVE,
    ) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  getLatestChannel(peerId: string, role: ChannelRole, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel | null {
    const row = this._stmts.getLatestByPeer.get(peerId, role, channelKind) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  /** When the first channel with this peer in this role was created (ms), or null when there is none. */
  getFirstChannelCreatedAt(peerId: string, role: ChannelRole): number | null {
    const row = this._stmts.getFirstCreatedByPeer.get(peerId, role) as { first: number | null } | undefined;
    return row?.first ?? null;
  }

  getLatestChannelByPeerAndBuyer(peerId: string, role: ChannelRole, buyerEvmAddr: string, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel | null {
    const row = this._stmts.getLatestByPeerAndBuyer.get(peerId, role, buyerEvmAddr, channelKind) as ChannelRow | undefined;
    return row ? rowToChannel(row) : null;
  }

  updateChannelStatus(sessionId: string, status: ChannelStatus, settledAmount?: string): void {
    const now = Date.now();
    if (settledAmount !== undefined) {
      this._stmts.updateStatusWithAmount.run(status, now, settledAmount, now, sessionId);
    } else {
      this._stmts.updateStatus.run(status, now, sessionId);
    }
  }

  updateTokensDelivered(sessionId: string, tokens: string, requestCount: number): void {
    this._stmts.updateTokens.run(tokens, requestCount, Date.now(), sessionId);
  }

  getMaxNonce(role: ChannelRole): number {
    const row = this._stmts.getMaxNonce.get(role) as { max_nonce: number | null } | undefined;
    return row?.max_nonce ?? 0;
  }

  /** List all channels ordered by most recent first. */
  listAllChannels(limit = 100, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel[] {
    const rows = this._stmts.listAll.all(channelKind, limit) as ChannelRow[];
    return rows.map(rowToChannel);
  }

  /** Get all active channels for a given role (buyer or seller). */
  getActiveChannels(role: ChannelRole, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel[] {
    const rows = this._stmts.getActiveChannels.all(role, channelKind, CHANNEL_STATUS.ACTIVE) as ChannelRow[];
    return rows.map(rowToChannel);
  }

  /**
   * Peers with a channel of any kind not known to have ended: active, or
   * timed out without a recorded settlement (its close attempts ran out, and
   * it may still be open on-chain until a retry closes it).
   */
  getUnresolvedPeerIds(role: ChannelRole): string[] {
    const rows = this._stmts.getUnresolvedPeerIds.all(role, CHANNEL_STATUS.ACTIVE, CHANNEL_STATUS.TIMEOUT) as Array<{ peer_id: string }>;
    return rows.map((row) => row.peer_id);
  }

  /**
   * Since when this store knows of channels: when it was created, or its oldest
   * channel if that is older (a store from before migrations were tracked).
   * Channels from before, if any, are unknown to it, as after a restore without it.
   */
  getHistoryStart(): number {
    const row = this._db.prepare(`
      SELECT MIN(at) AS at FROM (
        SELECT MIN(applied_at) AS at FROM schema_version
        UNION ALL SELECT MIN(created_at) FROM payment_channels
      )
    `).get() as { at: number };
    return row.at;
  }

  getActiveChannelsByBuyer(role: ChannelRole, buyerEvmAddr: string, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel[] {
    const rows = this._stmts.getActiveChannelsByBuyer.all(role, buyerEvmAddr, channelKind, CHANNEL_STATUS.ACTIVE) as ChannelRow[];
    return rows.map(rowToChannel);
  }

  /** All channels for a given buyer (any status), ordered by most recent first. */
  getAllChannelsByBuyer(role: ChannelRole, buyerEvmAddr: string, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel[] {
    const rows = this._db
      .prepare(
        'SELECT * FROM payment_channels WHERE role = ? AND buyer_evm_addr = ? AND channel_kind = ? ORDER BY created_at DESC',
      )
      .all(role, buyerEvmAddr, channelKind) as ChannelRow[];
    return rows.map(rowToChannel);
  }

  getBuyerPaymentChannels(buyerEvmAddr: string): StoredChannel[] {
    const rows = this._db.prepare(
      'SELECT * FROM payment_channels WHERE role = ? AND buyer_evm_addr = ? AND channel_kind IN (?, ?) ORDER BY created_at DESC',
    ).all(CHANNEL_ROLE.BUYER, buyerEvmAddr, CHANNEL_KIND.PAID, CHANNEL_KIND.ONE_OFF) as ChannelRow[];
    return rows.map(rowToChannel);
  }

  /** A buyer's channels in one status, newest first, read through the buyer/status index. */
  getBuyerPaymentChannelsByStatus(buyerEvmAddr: string, status: string): StoredChannel[] {
    const rows = this._stmts.getBuyerPaymentChannelsByStatus.all(
      CHANNEL_ROLE.BUYER, buyerEvmAddr, status, CHANNEL_KIND.PAID, CHANNEL_KIND.ONE_OFF,
    ) as ChannelRow[];
    return rows.map(rowToChannel);
  }

  /**
   * Channel counts and amounts per status for every channel of a role and the
   * given kinds, summed in SQLite (no history limit, nothing loaded).
   */
  getRoleTotalsByStatus(role: ChannelRole, channelKinds: readonly ChannelKind[] = [CHANNEL_KIND.PAID]): Array<{
    status: string;
    count: number;
    tokensDelivered: bigint;
    settledAmount: bigint;
  }> {
    if (channelKinds.length === 0) return [];
    const rows = this._db.prepare(`
      SELECT status, COUNT(*) AS count,
        COALESCE(SUM(CAST(tokens_delivered AS INTEGER)), 0) AS delivered,
        COALESCE(SUM(CAST(settled_amount AS INTEGER)), 0) AS settled
      FROM payment_channels
      WHERE role = ? AND channel_kind IN (${channelKinds.map(() => '?').join(', ')})
      GROUP BY status
    `).all(role, ...channelKinds) as Array<{ status: string; count: number; delivered: number; settled: number }>;
    return rows.map((row) => ({ status: row.status, count: row.count, tokensDelivered: BigInt(row.delivered), settledAmount: BigInt(row.settled) }));
  }

  /** Aggregate totals across all channels for a given peer and role. */
  getTotalsByPeer(peerId: string, role: ChannelRole, channelKind: ChannelKind = CHANNEL_KIND.PAID): {
    totalSessions: number;
    totalRequests: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalAuthorizedUsdc: bigint;
    firstSessionAt: number | null;
    lastSessionAt: number | null;
  } {
    const row = this._db.prepare(`
      SELECT
        COUNT(*) as total_sessions,
        COALESCE(SUM(request_count), 0) as total_requests,
        COALESCE(SUM(CAST(tokens_delivered AS INTEGER)), 0) as total_input_tokens,
        COALESCE(SUM(CAST(previous_consumption AS INTEGER)), 0) as total_output_tokens,
        COALESCE(SUM(CAST(auth_max AS INTEGER)), 0) as total_authorized,
        MIN(reserved_at) as first_session_at,
        MAX(updated_at) as last_session_at
      FROM payment_channels
      WHERE peer_id = ? AND role = ? AND channel_kind = ?
    `).get(peerId, role, channelKind) as {
      total_sessions: number;
      total_requests: number;
      total_input_tokens: number;
      total_output_tokens: number;
      total_authorized: number;
      first_session_at: number | null;
      last_session_at: number | null;
    };
    return {
      totalSessions: row.total_sessions,
      totalRequests: row.total_requests,
      totalInputTokens: row.total_input_tokens,
      totalOutputTokens: row.total_output_tokens,
      totalAuthorizedUsdc: BigInt(row.total_authorized),
      firstSessionAt: row.first_session_at,
      lastSessionAt: row.last_session_at,
    };
  }

  getTotalsByPeerAndBuyer(peerId: string, role: ChannelRole, buyerEvmAddr: string, channelKind: ChannelKind = CHANNEL_KIND.PAID): {
    totalSessions: number;
    totalRequests: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalAuthorizedUsdc: bigint;
    firstSessionAt: number | null;
    lastSessionAt: number | null;
  } {
    const row = this._stmts.getTotalsByPeerAndBuyer.get(peerId, role, buyerEvmAddr, channelKind) as {
      total_sessions: number;
      total_requests: number;
      total_input_tokens: number;
      total_output_tokens: number;
      total_authorized: number;
      first_session_at: number | null;
      last_session_at: number | null;
    };
    return {
      totalSessions: row.total_sessions,
      totalRequests: row.total_requests,
      totalInputTokens: row.total_input_tokens,
      totalOutputTokens: row.total_output_tokens,
      totalAuthorizedUsdc: BigInt(row.total_authorized),
      firstSessionAt: row.first_session_at,
      lastSessionAt: row.last_session_at,
    };
  }

  // ── Timeout queries ───────────────────────────────────────────

  getTimedOutChannels(timeoutSeconds: number, channelKind: ChannelKind = CHANNEL_KIND.PAID): StoredChannel[] {
    const cutoff = Date.now() - timeoutSeconds * 1000;
    const rows = this._stmts.getTimedOut.all(channelKind, CHANNEL_STATUS.ACTIVE, cutoff) as ChannelRow[];
    return rows.map(rowToChannel);
  }

  /** Channels of any kind in `status` with no settlement recorded, least recently updated first. */
  getUnsettledChannelsByStatus(role: ChannelRole, status: ChannelStatus, limit = 100): StoredChannel[] {
    const rows = this._stmts.getUnsettledByStatus.all(role, status, limit) as ChannelRow[];
    return rows.map(rowToChannel);
  }

  // ── Ended-channel notices ─────────────────────────────────────

  /**
   * Remember that `sessionId`, a channel of the AntseedChannels contract at
   * `channelsAddress` (null when unknown), ended and its listener has not
   * handled that yet; `poolAddress` is the colony pool holding what it
   * settled, if any. Returns the stored notice: the one already there, if any.
   */
  addEndedChannelNotice(sessionId: string, channelsAddress: string | null, poolAddress: string | null = null): EndedChannelNotice {
    this._stmts.addEndedNotice.run(sessionId, channelsAddress, poolAddress, Date.now());
    return rowToEndedNotice(this._stmts.getEndedNotice.get(sessionId) as EndedNoticeRow);
  }

  /**
   * Give a channel its final status and store its ended-channel notice in one
   * write, so a crash never leaves an ended channel nobody will be told about.
   */
  endChannelWithNotice(sessionId: string, status: ChannelStatus, settledAmount?: string, poolAddress: string | null = null): EndedChannelNotice {
    return this._endChannelWithNoticeTxn(sessionId, status, settledAmount, poolAddress);
  }

  removeEndedChannelNotice(sessionId: string): void {
    this._stmts.removeEndedNotice.run(sessionId);
  }

  /** Record a notice's failed attempts so far, and not to try it again before `notBefore`. */
  deferEndedChannelNotice(sessionId: string, failures: number, notBefore: number): void {
    this._stmts.deferEndedNotice.run(failures, notBefore, sessionId);
  }

  /** Up to `limit` notices to try at `now`, the one due longest first. */
  getDueEndedChannelNotices(now: number, limit: number): EndedChannelNotice[] {
    return (this._stmts.getDueEndedNotices.all(now, limit) as EndedNoticeRow[]).map(rowToEndedNotice);
  }

  /** Ended channels still to be handled, due or not. */
  countEndedChannelNotices(): number {
    return (this._stmts.countEndedNotices.get() as { count: number }).count;
  }

  // ── Colony-pool channel workers ───────────────────────────────

  /** Record that `worker` (lowercase) served a request on `sessionId`. */
  addChannelWorker(sessionId: string, worker: string): void {
    this._stmts.addChannelWorker.run(sessionId, worker);
  }

  /** The workers recorded serving `sessionId`, lowercase. */
  getChannelWorkers(sessionId: string): string[] {
    return (this._stmts.getChannelWorkers.all(sessionId) as { worker: string }[]).map((row) => row.worker);
  }

  // ── Inference receipts (seller side, see seller-receipt-ledger.ts) ──

  /** A channel's receipts numbered `fromIndex` to `toIndex`, both included, in number order. */
  getInferenceReceipts(sessionId: string, fromIndex: number, toIndex: number): StoredInferenceReceipt[] {
    return (this._stmts.getInferenceReceipts.all(sessionId, fromIndex, toIndex) as Array<Record<string, unknown>>).map((row) => ({
      sessionId: row.session_id as string,
      index: row.idx as number,
      requestId: row.request_id as string,
      worker: row.worker as string,
      requestHash: row.request_hash as string,
      responseHash: row.response_hash as string,
      cost: row.cost as string,
      cumulativeAmount: row.cumulative_amount as string,
      servedAt: row.served_at as number,
      signature: row.signature as string,
    }));
  }

  addInferenceReceipt(receipt: StoredInferenceReceipt): void {
    this._stmts.addInferenceReceipt.run({ ...receipt, createdAt: Date.now() });
  }

  /** The buyer's SpendingAuth that signed the channel's first receipts in, or null. */
  getInferenceReceiptAnchor(sessionId: string): ReceiptAnchor | null {
    const row = this._stmts.getInferenceReceiptAnchor.get(sessionId) as Record<string, unknown> | undefined;
    return row ? {
      sessionId: row.session_id as string,
      receiptCount: row.receipt_count as number,
      cumulativeAmount: row.cumulative_amount as string,
      metadata: row.metadata as string,
      buyerSignature: row.buyer_signature as string,
      frontier: row.frontier as string,
    } : null;
  }

  /** Keep `anchor` as the channel's anchor, in place of the one before. */
  setInferenceReceiptAnchor(anchor: ReceiptAnchor): void {
    this._stmts.setInferenceReceiptAnchor.run({ ...anchor, updatedAt: Date.now() });
  }

  /** Delete the channel's receipts numbered `fromIndex` and above, except any its anchor signs in. */
  dropInferenceReceipts(sessionId: string, fromIndex: number): void {
    this._stmts.dropInferenceReceipts.run({ sessionId, fromIndex });
  }

  // ── Receipt CRUD ──────────────────────────────────────────────

  insertReceipt(receipt: Omit<StoredReceipt, 'id'>): void {
    this._stmts.insertReceipt.run({
      sessionId: receipt.sessionId,
      runningTotal: receipt.runningTotal,
      requestCount: receipt.requestCount,
      responseHash: receipt.responseHash,
      sellerSig: receipt.sellerSig,
      buyerAckSig: receipt.buyerAckSig,
      createdAt: receipt.createdAt,
    });
  }

  getReceipts(sessionId: string): StoredReceipt[] {
    const rows = this._stmts.getReceipts.all(sessionId) as ReceiptRow[];
    return rows.map(rowToReceipt);
  }

  /** Atomically update tokens delivered and insert receipt in a single transaction. */
  updateDeliveredAndInsertReceipt(
    sessionId: string,
    tokens: string,
    requestCount: number,
    receipt: Omit<StoredReceipt, 'id'>,
  ): void {
    this._updateDeliveredAndInsertReceiptTxn(sessionId, tokens, requestCount, receipt);
  }

  /** Update receipt ack directly by composite key (no load-all-then-filter). */
  updateReceiptAck(sessionId: string, runningTotal: string, requestCount: number, buyerAckSig: string): void {
    this._stmts.updateReceiptAck.run(buyerAckSig, sessionId, runningTotal, requestCount);
  }

  // ── Service total CRUD ────────────────────────────────────────

  replaceServiceTotals(sessionId: string, totals: Omit<StoredChannelServiceTotal, 'sessionId' | 'updatedAt'>[]): void {
    const updatedAt = Date.now();
    this._replaceServiceTotalsTxn(
      sessionId,
      totals.map((total) => ({
        sessionId,
        ...total,
        updatedAt,
      })),
    );
  }

  replaceMetadataServiceTotals(sessionId: string, services: readonly SpendingAuthServiceMetadata[] = []): void {
    this.replaceServiceTotals(sessionId, this._metadataTotals(services));
  }

  /** Persist the signed channel snapshot and its exact service totals atomically. */
  commitAuthorization(
    channel: StoredChannel,
    services: readonly SpendingAuthServiceMetadata[] = [],
  ): void {
    const updatedAt = Date.now();
    const totals = this._metadataTotals(services).map((total) => ({
      sessionId: channel.sessionId,
      ...total,
      updatedAt,
    }));
    this._commitAuthorizationTxn(channel, totals);
  }

  getServiceTotals(sessionId: string): StoredChannelServiceTotal[] {
    const rows = this._stmts.getServiceTotals.all(sessionId) as ServiceTotalRow[];
    return rows.map(rowToServiceTotal);
  }

  /**
   * Aggregate per-service usage across every channel owned by `buyerEvmAddr`
   * (all statuses, paid and free). Values are summed as bigints in JS — the
   * columns are TEXT-encoded bigints, so SQL SUM would silently lose precision.
   */
  getBuyerServiceUsageTotals(buyerEvmAddr: string): BuyerServiceUsageTotal[] {
    const rows = this._db
      .prepare(`
        SELECT t.service_id, t.cumulative_amount, t.cumulative_input_tokens,
               t.cumulative_cached_input_tokens, t.cumulative_output_tokens,
               t.cumulative_request_count, t.cumulative_output_images,
               t.cumulative_video_generations, t.cumulative_video_seconds,
               t.cumulative_input_characters
        FROM payment_channel_service_totals t
        JOIN payment_channels c ON c.session_id = t.session_id
        WHERE c.role = ? AND c.buyer_evm_addr = ?
      `)
      .all(CHANNEL_ROLE.BUYER, buyerEvmAddr) as Array<{
        service_id: string;
        cumulative_amount: string;
        cumulative_input_tokens: string;
        cumulative_cached_input_tokens: string;
        cumulative_output_tokens: string;
        cumulative_request_count: string;
        cumulative_output_images: string;
        cumulative_video_generations: string;
        cumulative_video_seconds: string;
        cumulative_input_characters: string;
      }>;

    const byService = new Map<string, {
      amount: bigint;
      input: bigint;
      cached: bigint;
      output: bigint;
      requests: bigint;
      images: bigint;
      videoGenerations: bigint;
      videoSeconds: bigint;
      inputCharacters: bigint;
    }>();
    const toBigInt = (value: string): bigint => {
      try { return BigInt(value || '0'); } catch { return 0n; }
    };
    for (const row of rows) {
      const entry = byService.get(row.service_id) ?? {
        amount: 0n,
        input: 0n,
        cached: 0n,
        output: 0n,
        requests: 0n,
        images: 0n,
        videoGenerations: 0n,
        videoSeconds: 0n,
        inputCharacters: 0n,
      };
      entry.amount += toBigInt(row.cumulative_amount);
      entry.input += toBigInt(row.cumulative_input_tokens);
      entry.cached += toBigInt(row.cumulative_cached_input_tokens);
      entry.output += toBigInt(row.cumulative_output_tokens);
      entry.requests += toBigInt(row.cumulative_request_count);
      entry.images += toBigInt(row.cumulative_output_images);
      entry.videoGenerations += toBigInt(row.cumulative_video_generations);
      entry.videoSeconds += toBigInt(row.cumulative_video_seconds);
      entry.inputCharacters += toBigInt(row.cumulative_input_characters);
      byService.set(row.service_id, entry);
    }
    return Array.from(byService.entries()).map(([serviceId, entry]) => ({
      serviceId,
      amountUsdc: entry.amount.toString(),
      inputTokens: entry.input.toString(),
      cachedInputTokens: entry.cached.toString(),
      outputTokens: entry.output.toString(),
      outputImages: entry.images.toString(),
      videoGenerations: entry.videoGenerations.toString(),
      videoSeconds: entry.videoSeconds.toString(),
      inputCharacters: entry.inputCharacters.toString(),
      requestCount: Number(entry.requests),
    }));
  }

  getMetadataServiceTotals(sessionId: string): SpendingAuthServiceMetadata[] {
    return this.getServiceTotals(sessionId).map((total) => ({
      serviceId: total.serviceId,
      cumulativeAmount: BigInt(total.cumulativeAmount),
      cumulativeInputTokens: BigInt(total.cumulativeInputTokens),
      cumulativeCachedInputTokens: BigInt(total.cumulativeCachedInputTokens),
      cumulativeOutputTokens: BigInt(total.cumulativeOutputTokens),
      cumulativeRequestCount: BigInt(total.cumulativeRequestCount),
      cumulativeOutputImages: BigInt(total.cumulativeOutputImages ?? '0'),
      cumulativeVideoGenerations: BigInt(total.cumulativeVideoGenerations ?? '0'),
      cumulativeVideoSeconds: BigInt(total.cumulativeVideoSeconds ?? '0'),
      cumulativeInputCharacters: BigInt(total.cumulativeInputCharacters ?? '0'),
    }));
  }

  getChannelMetadata(channel: StoredChannel): SpendingAuthMetadata {
    const services = this.getMetadataServiceTotals(channel.sessionId);
    return {
      cumulativeInputTokens: BigInt(channel.tokensDelivered),
      cumulativeOutputTokens: BigInt(channel.previousConsumption),
      cumulativeRequestCount: BigInt(channel.requestCount),
      // No channel column for images — recovered from the per-service rows.
      cumulativeOutputImages: services.reduce((sum, s) => sum + s.cumulativeOutputImages, 0n),
      cumulativeVideoGenerations: services.reduce((sum, s) => sum + (s.cumulativeVideoGenerations ?? 0n), 0n),
      cumulativeVideoSeconds: services.reduce((sum, s) => sum + (s.cumulativeVideoSeconds ?? 0n), 0n),
      cumulativeInputCharacters: services.reduce((sum, s) => sum + (s.cumulativeInputCharacters ?? 0n), 0n),
      services,
    };
  }

  private _metadataTotals(
    services: readonly SpendingAuthServiceMetadata[],
  ): Omit<StoredChannelServiceTotal, 'sessionId' | 'updatedAt'>[] {
    return services.map((service) => ({
      serviceId: service.serviceId,
      cumulativeAmount: service.cumulativeAmount.toString(),
      cumulativeInputTokens: service.cumulativeInputTokens.toString(),
      cumulativeCachedInputTokens: service.cumulativeCachedInputTokens.toString(),
      cumulativeOutputTokens: service.cumulativeOutputTokens.toString(),
      cumulativeRequestCount: service.cumulativeRequestCount.toString(),
      cumulativeOutputImages: (service.cumulativeOutputImages ?? 0n).toString(),
      cumulativeVideoGenerations: (service.cumulativeVideoGenerations ?? 0n).toString(),
      cumulativeVideoSeconds: (service.cumulativeVideoSeconds ?? 0n).toString(),
      cumulativeInputCharacters: (service.cumulativeInputCharacters ?? 0n).toString(),
    }));
  }

  // ── Lifecycle ─────────────────────────────────────────────────

  close(): void {
    this._db.close();
  }
}

// ── Row types ─────────────────────────────────────────────────

interface ChannelRow {
  payment_recovery: string | null;
  one_off_request_id: string | null;
  session_id: string;
  peer_id: string;
  role: string;
  channel_kind: string;
  seller_evm_addr: string;
  buyer_evm_addr: string;
  nonce: number;
  auth_max: string;
  deadline: number;
  previous_session_id: string;
  previous_consumption: string;
  tokens_delivered: string;
  request_count: number;
  reserved_at: number;
  settled_at: number | null;
  settled_amount: string | null;
  status: string;
  latest_buyer_sig: string | null;
  latest_metadata_auth_sig: string | null;
  latest_metadata: string | null;
  created_at: number;
  updated_at: number;
}

interface ReceiptRow {
  id: number;
  session_id: string;
  running_total: string;
  request_count: number;
  response_hash: string;
  seller_sig: string;
  buyer_ack_sig: string | null;
  created_at: number;
}

interface ServiceTotalRow {
  session_id: string;
  service_id: string;
  cumulative_amount: string;
  cumulative_input_tokens: string;
  cumulative_cached_input_tokens: string;
  cumulative_output_tokens: string;
  cumulative_request_count: string;
  cumulative_output_images: string;
  cumulative_video_generations: string;
  cumulative_video_seconds: string;
  cumulative_input_characters: string;
  updated_at: number;
}

function rowToChannel(row: ChannelRow): StoredChannel {
  return {
    ...(row.payment_recovery ? JSON.parse(row.payment_recovery) : {}),
    sessionId: row.session_id,
    peerId: row.peer_id,
    role: row.role as ChannelRole,
    channelKind: (row.channel_kind ?? CHANNEL_KIND.PAID) as ChannelKind,
    sellerEvmAddr: row.seller_evm_addr,
    buyerEvmAddr: row.buyer_evm_addr,
    nonce: row.nonce,
    authMax: row.auth_max,
    deadline: row.deadline,
    previousSessionId: row.previous_session_id,
    previousConsumption: row.previous_consumption,
    tokensDelivered: row.tokens_delivered,
    requestCount: row.request_count,
    reservedAt: row.reserved_at,
    settledAt: row.settled_at,
    settledAmount: row.settled_amount,
    status: row.status as StoredChannel['status'],
    latestBuyerSig: row.latest_buyer_sig,
    latestSpendingAuthSig: row.latest_metadata_auth_sig,
    latestMetadata: row.latest_metadata,
    ...(row.one_off_request_id ? { oneOffRequestId: row.one_off_request_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToReceipt(row: ReceiptRow): StoredReceipt {
  return {
    id: row.id,
    sessionId: row.session_id,
    runningTotal: row.running_total,
    requestCount: row.request_count,
    responseHash: row.response_hash,
    sellerSig: row.seller_sig,
    buyerAckSig: row.buyer_ack_sig,
    createdAt: row.created_at,
  };
}

function rowToServiceTotal(row: ServiceTotalRow): StoredChannelServiceTotal {
  return {
    sessionId: row.session_id,
    serviceId: row.service_id,
    cumulativeAmount: row.cumulative_amount,
    cumulativeInputTokens: row.cumulative_input_tokens,
    cumulativeCachedInputTokens: row.cumulative_cached_input_tokens,
    cumulativeOutputTokens: row.cumulative_output_tokens,
    cumulativeRequestCount: row.cumulative_request_count,
    cumulativeOutputImages: row.cumulative_output_images ?? '0',
    cumulativeVideoGenerations: row.cumulative_video_generations ?? '0',
    cumulativeVideoSeconds: row.cumulative_video_seconds ?? '0',
    cumulativeInputCharacters: row.cumulative_input_characters ?? '0',
    updatedAt: row.updated_at,
  };
}
