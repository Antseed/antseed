import { DEFAULT_BUYER_IDENTITY } from '@antseed/node'
import Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { isRoutingPolicy, normalizePolicy, type RoutingPolicy } from '../routing-policy/policy.js'
import { ADMIN_TOKEN_PREFIX, apiKeyHint, generateApiKey, hashApiKey, newKeyId } from './keys.js'
import {
  BUDGET_PERIODS,
  LIMIT_PERIODS,
  NO_BUDGET_LIMITS,
  fullLimits,
  periodResetsAt,
  periodStart,
  type BudgetLimits,
  type BudgetPeriod,
  type BudgetSpend,
  type LimitPeriod,
  type SpendLimits,
} from './limits.js'
import { splitPinnedModel } from './pinned-model.js'
import { paidStatementSpendSql, statementRollupBackfillSql, statementServiceSql } from './statement-rollup-sql.js'
import { MIGRATIONS } from './store-migrations.js'
import { HOUR_MS as ROLLUP_HOUR_MS, USAGE_TOTALS, usageRollupLedgerBackfillSql, usageRollupRequestBackfillSql } from './usage-rollup-sql.js'
import { parseServedSelection, type ServedSelection } from '../proxy/route-selection.js'
import { requestVideoJob } from './video-jobs.js'
import type { AlertEventGroup } from './alerts/groups.js'
import type { PaymentRequirements } from './x402.js'

export type ApiKeySource = 'created' | 'tunnel-env'
export type ApiKeyStatus = 'active' | 'revoked'
export type OrgRole = 'owner' | 'admin' | 'member'
export type WorkspaceRole = 'admin' | 'member'
export type MemberStatus = 'active' | 'invited' | 'disabled'

export const DEFAULT_WORKSPACE_ID = 'ws_default'

export interface ApiKeyRecord {
  id: string
  label: string
  hint: string
  /** Buyer identity (wallet) that pays for this key's requests: its workspace's. */
  buyerIdentity: string
  workspaceId: string
  /** Member the key belongs to; null for keys created by the CLI or a management token. */
  ownerMemberId: string | null
  source: ApiKeySource
  status: ApiKeyStatus
  /** Set by workspace admins (the admin layer). */
  limits: BudgetLimits
  routingPolicy: RoutingPolicy | null
  /**
   * Set by the key's owner on top of the admin layer (the owner layer): they
   * may change these freely, but each only narrows the admin layer, so the
   * owner can never get more than the admins allow.
   */
  ownerLimits: BudgetLimits
  ownerRoutingPolicy: RoutingPolicy | null
  /** Whether the key holder may fund the key's wallet with x402 top-ups. */
  topupEnabled: boolean
  expiresAt: number | null
  createdAt: number
  revokedAt: number | null
  lastUsedAt: number | null
}

export interface WorkspaceRecord {
  id: string
  name: string
  buyerIdentity: string
  isDefault: boolean
  /** Cached address of the buyer identity's wallet; null until known. */
  walletAddress: string | null
  limits: BudgetLimits
  /** Set by workspace admins. */
  routingPolicy: RoutingPolicy | null
  /** Set by org admins; applied before `routingPolicy`. */
  orgRoutingPolicy: RoutingPolicy | null
  createdAt: number
}

/** Whose chat history: a console member's, or an API key holder's (the CLI and key sessions). */
/** Who starred a model: a console member, or an API-key session. */
export interface FavoriteOwner {
  kind: 'member' | 'key'
  id: string
}

export interface ChatThreadOwner {
  kind: 'member' | 'key'
  id: string
  workspaceId: string
}

export interface ChatThreadSummary {
  id: string
  workspaceId: string
  owner: { kind: 'member' | 'key'; id: string }
  title: string
  model: string | null
  peerId: string | null
  createdAt: number
  updatedAt: number
}

export interface ChatThreadRecord extends ChatThreadSummary {
  /** AI SDK UIMessages, as the web chat and `antseed chat` exchange them. */
  messages: unknown[]
}

interface ChatThreadRow {
  id: string
  workspace_id: string
  owner_kind: 'member' | 'key'
  owner_id: string
  title: string
  model: string | null
  peer_id: string | null
  created_at: number
  updated_at: number
}

function chatThreadSummary(row: ChatThreadRow): ChatThreadSummary {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    owner: { kind: row.owner_kind, id: row.owner_id },
    title: row.title,
    model: row.model,
    peerId: row.peer_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export interface MemberRecord {
  id: string
  label: string
  email: string | null
  orgRole: OrgRole
  status: MemberStatus
  limits: BudgetLimits
  routingPolicy: RoutingPolicy | null
  maxKeys: number | null
  createdAt: number
  /** When they first joined (used an invite, claimed the console or added a sign-in method); null if they never did. */
  joinedAt: number | null
}

/** Not active and never joined, by the store's record alone; the console also requires that they have no sign-in method. */
export function memberHasNotJoined(member: Pick<MemberRecord, 'status' | 'joinedAt'>): boolean {
  return member.status !== 'active' && member.joinedAt === null
}

/**
 * Invited and never joined: not active, never joined by the store's record
 * and no sign-in method. A disabled member whose invite was revoked or
 * expired counts too; a member who joined and later lost every sign-in
 * method does not. The console's `neverJoined` flag comes from here.
 */
export function hasNeverJoined(member: Pick<MemberRecord, 'status' | 'joinedAt'>, credentials: readonly unknown[]): boolean {
  return memberHasNotJoined(member) && credentials.length === 0
}

export interface InviteRecord {
  id: string
  memberId: string
  label: string
  email: string | null
  orgRole: OrgRole
  workspaces: Array<{ workspaceId: string; role: WorkspaceRole }>
  createdBy: string | null
  expiresAt: number
  usedAt: number | null
  createdAt: number
}

export interface PeerListRecord {
  id: string
  name: string
  description: string | null
  peerIds: string[]
  createdAt: number
}

export interface PresetRecord {
  id: string
  slug: string
  name: string
  workspaceId: string | null
  model: string
  routingPolicy: RoutingPolicy | null
  systemPrompt: string | null
  params: Record<string, unknown>
  createdAt: number
}

export interface AdminTokenRecord {
  id: string
  label: string
  hint: string
  scope: 'admin' | 'read'
  createdBy: string | null
  /** Null never expires (owners only). */
  expiresAt: number | null
  createdAt: number
  lastUsedAt: number | null
  revokedAt: number | null
}

export type AuditActorKind = 'member' | 'token' | 'key' | 'system' | 'cli'

/** One audit-log row; same shape as the console's `AuditEntry`. */
export interface AuditRecord {
  id: string
  at: number
  actor: { kind: AuditActorKind; id: string | null; label: string | null }
  action: string
  target: { kind: string; id: string | null; label: string | null } | null
  details: Record<string, unknown>
  ip: string | null
}

/** Input of `GatewayStore.recordAudit`. Never put secrets in `details`. */
export interface AuditInput {
  actor: { kind: AuditActorKind; id: string | null; label?: string | null }
  /** Dotted verb, e.g. "key.create", "workspace.policy.update". */
  action: string
  target?: { kind: string; id: string | null; label?: string | null } | null
  details?: Record<string, unknown>
  ip?: string | null
}

/**
 * Balance movements per key, as signed deltas in USDC base units: spend is
 * negative, credit (a top-up or payment received for the key) is positive.
 * `externalRef` makes every write idempotent against its source event.
 */
export type LedgerEntryKind = 'spend' | 'credit'

/** An x402 top-up handed to the network's relayers (see `topup-settlement.ts`). */
export interface TopupPaymentRecord {
  network: string
  /** Lowercase. */
  payer: string
  /** Lowercase bytes32 hex. */
  nonce: string
  keyId: string
  buyerIdentity: string
  payTo: string
  amountUsdc: number
  validBefore: number
  /** A block no later than the one the payment was handed on at. */
  fromBlock: number
  /** keccak256 of the payer's signature: a resend is the same payment only with the same signature. */
  signatureHash: string
  status: 'pending' | 'paid' | 'not_paid'
  transactionHash: string | null
  /** Why a `not_paid` payment never paid. */
  reason: TopupNotPaidReason | null
  createdAt: number
  /** When the chain was last read for it, so pending payments take turns. */
  checkedAt: number | null
  settledAt: number | null
}

/** cancelled by the payer, used by another transfer with the same nonce, or expired unused. */
export type TopupNotPaidReason = 'cancelled' | 'used-otherwise' | 'expired'

interface TopupPaymentRow {
  network: string
  payer: string
  nonce: string
  key_id: string
  buyer_identity: string
  pay_to: string
  amount_usdc: number
  valid_before: number
  from_block: number
  signature_hash: string
  status: TopupPaymentRecord['status']
  transaction_hash: string | null
  reason: TopupNotPaidReason | null
  created_at: number
  checked_at: number | null
  settled_at: number | null
}

function toTopupPayment(row: TopupPaymentRow): TopupPaymentRecord {
  return {
    network: row.network,
    payer: row.payer,
    nonce: row.nonce,
    keyId: row.key_id,
    buyerIdentity: row.buyer_identity,
    payTo: row.pay_to,
    amountUsdc: row.amount_usdc,
    validBefore: row.valid_before,
    fromBlock: row.from_block,
    signatureHash: row.signature_hash,
    status: row.status,
    transactionHash: row.transaction_hash,
    reason: row.reason,
    createdAt: row.created_at,
    checkedAt: row.checked_at,
    settledAt: row.settled_at,
  }
}

export interface LedgerEntryInput {
  kind: LedgerEntryKind
  keyId: string
  buyerIdentity: string
  amountUsdc: number
  externalRef: string
  requestTag?: string | null
  sellerPeerId?: string | null
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  note?: string | null
  createdAt: number
  /**
   * Who the spend counts against, fixed when it is recorded. Missing fields
   * come from the request (`requestTag`), else from the key as it is now.
   */
  workspaceId?: string | null
  memberId?: string | null
  model?: string | null
  endUser?: string | null
  /** Spend that paid a routing service for its ranking, not a seller for inference. */
  routingFee?: boolean
}

/** An answer sold without an API key, and the x402 payment that was sent to be settled for it. */
export interface SoldRequestRecord {
  payer: string
  requestHash: string
  /** What its payer signed the payment with: who knows only its ID does not get the answer. */
  signature: string
  /** The URL of the facilitator that the payment was signed for: no other one can settle it. */
  facilitator: string
  /** What the payment has to pay. */
  requirements: PaymentRequirements
  /** Null while it is not known whether the payment settled. */
  settledAt: number | null
  /** The ledger transaction that paid, or empty if the facilitator has not named it. */
  transaction: string
  answer: Buffer
}

export interface VideoCommitmentRecord {
  job: string
  keyId: string
  memberId: string | null
  workspaceId: string
  amountUsdc: number
  expiresAt: number
  /** When a retrieve last streamed the whole file; null until then. */
  deliveredAt: number | null
}

const VIDEO_COMMITMENT_COLUMNS = 'job, key_id, member_id, workspace_id, amount_usdc, expires_at, delivered_at'

type VideoCommitmentRow = {
  job: string; key_id: string; member_id: string | null; workspace_id: string; amount_usdc: number; expires_at: number; delivered_at: number | null
}

function videoCommitmentFromRow(row: VideoCommitmentRow): VideoCommitmentRecord {
  return {
    job: row.job,
    keyId: row.key_id,
    memberId: row.member_id,
    workspaceId: row.workspace_id,
    amountUsdc: row.amount_usdc,
    expiresAt: row.expires_at,
    deliveredAt: row.delivered_at,
  }
}

export interface GatewayRequestStart {
  tag: string
  keyId: string
  buyerIdentity: string
  method: string
  path: string
  model: string | null
  startedAt: number
  /** Default to the key's workspace and owner. */
  workspaceId?: string | null
  memberId?: string | null
  endUser?: string | null
  /** A native video request: a create, or a retrieve (a poll until it delivers the file) with its job ID. */
  video?: { action: 'create' | 'poll'; jobId: string | null } | null
}

/**
 * A native video request's part in its job. Only the delivery is charged;
 * a create shows the charge of its job's delivery once there is one.
 */
export type VideoAction = 'create' | 'poll' | 'delivery'

export interface RequestVideo {
  action: VideoAction
  jobId: string | null
  /** A create's job charge: the spend on the retrieve that delivered its file, null until then. */
  chargedUsdc: number | null
}

export interface RequestOutcome {
  sellerPeerId?: string | null
  latencyMs?: number | null
  /** Streamed answers only: time to the seller's first frame, and output tokens per second after it. */
  firstTokenMs?: number | null
  tokensPerSecond?: number | null
  endUser?: string | null
  /** Served by a free seller (all advertised prices zero): no spend will be reported. */
  servedFree?: boolean
  /** Video create: the job ID the seller accepted. */
  videoJobId?: string | null
  /** Video create: the buyer's price for the accepted job, in USDC base units, when it reported one. */
  videoPriceUsdc?: number | null
  /** Video retrieve: it delivered the finished file (so it carries the job's charge). */
  videoDelivered?: boolean
  /** A routing service ranked the request. */
  router?: RequestRouter | null
  /** The model (service) that answered, as the buyer reported it. */
  servedModel?: string | null
  /** Model-routed requests: why automatic routing picked the seller that served it. */
  routeSelection?: ServedSelection | null
}

/** The routing service that ranked a request, and which of its recommendations served it. */
export interface RequestRouter {
  peerId: string
  service: string | null
  /** The recommendation tried last (1 = the router's first pick): it served the request unless the request failed. Null when none was tried. */
  rank: number | null
}

/** One model's usage under a key: spend in USDC base units, tokens as the buyer metered them. */
export interface ModelUsage {
  model: string
  amountUsdc: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  requests: number
}

/** What a key listing shows: lifetime requests and spend, and spend since a given time. */
export interface KeyUsageSummary {
  requests: number
  spentUsdc: number
  spentSinceUsdc: number
}

export interface KeyUsageStats {
  requests: number
  failedRequests: number
  spentUsdc: number
  creditedUsdc: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

/** Narrows request-log and usage queries. `keyIds` is the caller's visibility scope (null = everything). */
export interface UsageFilter {
  keyIds?: readonly string[] | null
  workspaceId?: string | null
  keyId?: string | null
  memberId?: string | null
  model?: string | null
  /** Only requests this routing service ranked (its peer id). */
  routerPeerId?: string | null
  from?: number | null
  to?: number | null
}

/** Request-log filters on top of `UsageFilter`. */
export interface RequestLogFilter extends UsageFilter {
  /** 'error' = finished with status >= 400; requests still in flight are neither. */
  status?: 'ok' | 'error' | number | null
  /** Substring (case-insensitive) of the model, key label, end user, tag, seller, path, or error code/message. */
  q?: string | null
  /** Rows strictly older than this position (newest first). */
  before?: RequestCursor | null
  limit?: number
}

/** Position in the request log, ordered by (startedAt, tag) descending. */
export interface RequestCursor {
  startedAt: number
  tag: string
}

/** Why a request failed, from the gateway's own error or the buyer's/seller's error body. */
export interface RequestError {
  code: string | null
  message: string | null
}

export type UsageGroupBy = 'hour' | 'day' | 'model' | 'key' | 'member' | 'peer' | 'router' | 'workspace' | 'user'

/**
 * A usage group, split further by a second grouping when one was asked for.
 * `others` marks the row that folds the end users past the largest
 * `MAX_USER_GROUPS` (its count of them); its group is `OTHER_USERS_GROUP`.
 */
export type UsageGroupRow = { group: string | null; others?: number; splits?: UsageSplitRow[] } & UsageTotalsRow
export type UsageSplitRow = { group: string | null; others?: number } & UsageTotalsRow

/**
 * End users are whatever a key holder sends, so a report by user keeps the
 * largest ones and folds the rest into one row.
 */
export const MAX_USER_GROUPS = 100
export const OTHER_USERS_GROUP = '\u0000others'

/** Token counts a response reported about itself (`inputTokens` includes cached input). */
export interface ResponseTokenCounts {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

export interface UsageTotalsRow {
  requests: number
  failedRequests: number
  spentUsdc: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

export interface RequestLogRow {
  tag: string
  startedAt: number
  finishedAt: number | null
  keyId: string
  keyLabel: string
  workspaceId: string
  memberId: string | null
  endUser: string | null
  method: string
  path: string
  model: string | null
  status: number | null
  sellerPeerId: string | null
  /** The model that answered, when it differs from the one asked for (a router picked it). */
  servedModel: string | null
  router: RequestRouter | null
  latencyMs: number | null
  firstTokenMs: number | null
  tokensPerSecond: number | null
  spentUsdc: number | null
  /** The part of `spentUsdc` that paid the router for its ranking. */
  routingSpentUsdc: number | null
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  errorCode: string | null
  errorMessage: string | null
  /** Served by a free seller: its cost is $0 with no spend to wait for. */
  servedFree: boolean
  /**
   * A model request that did not fail (a 424 aside) and was not served free, but has no
   * spend recorded yet (the buyer reports it a moment after the response).
   * Video creates and polls are never charged, so they are never pending.
   */
  costPending: boolean
  /** Native video requests only. */
  video: RequestVideo | null
}

/** One request with its bodies (null unless content logging was on for it). */
export interface RequestDetailRow extends RequestLogRow {
  routeSelection: ServedSelection | null
  requestBody: string | null
  responseBody: string | null
}

export type BudgetScope = { keyId: string } | { memberId: string } | { workspaceId: string }

type KeyRow = {
  id: string
  label: string
  key_hint: string
  buyer_identity: string
  workspace_id: string | null
  owner_member_id: string | null
  source: ApiKeySource
  status: ApiKeyStatus
  daily_limit_usdc: number | null
  weekly_limit_usdc: number | null
  monthly_limit_usdc: number | null
  total_limit_usdc: number | null
  routing_policy: string | null
  owner_routing_policy: string | null
  owner_daily_limit_usdc: number | null
  owner_weekly_limit_usdc: number | null
  owner_monthly_limit_usdc: number | null
  owner_total_limit_usdc: number | null
  topup_enabled: number
  expires_at: number | null
  created_at: number
  revoked_at: number | null
  last_used_at: number | null
}

/** A row's cap columns (`daily_limit_usdc`, …), optionally prefixed (`owner_daily_limit_usdc`, …). */
type LimitColumns<Prefix extends string = ''> = Record<`${Prefix}${BudgetPeriod}_limit_usdc`, number | null>

type WorkspaceRow = LimitColumns & {
  id: string
  name: string
  buyer_identity: string
  is_default: number
  routing_policy: string | null
  org_routing_policy: string | null
  wallet_address: string | null
  created_at: number
}

type MemberRow = LimitColumns & {
  id: string
  label: string
  email: string | null
  org_role: OrgRole
  status: MemberStatus
  routing_policy: string | null
  max_keys: number | null
  created_at: number
  joined_at: number | null
}

type InviteRow = {
  id: string
  member_id: string
  label: string
  email: string | null
  org_role: OrgRole
  workspace_roles: string
  created_by: string | null
  expires_at: number
  used_at: number | null
  created_at: number
}

/** Best effort: a file we do not own (or a filesystem without modes) keeps its mode. */
function restrictMode(path: string, mode: number): void {
  try {
    if (existsSync(path)) chmodSync(path, mode)
  } catch {
    // not ours to change
  }
}

export function gatewayDir(dataDir: string): string {
  return join(dataDir, 'gateway')
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

function parsePolicy(raw: string | null): RoutingPolicy | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return isRoutingPolicy(parsed) ? normalizePolicy(parsed) : null
  } catch {
    return null
  }
}

function policyJson(policy: RoutingPolicy | null | undefined): string | null {
  return policy ? JSON.stringify(normalizePolicy(policy)) : null
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function rowLimits<Prefix extends string = ''>(row: LimitColumns<Prefix>, prefix = '' as Prefix): BudgetLimits {
  const limit = (period: BudgetPeriod) => row[`${prefix}${period}_limit_usdc` as `${Prefix}${BudgetPeriod}_limit_usdc`]
  return {
    daily: limit('daily'),
    weekly: limit('weekly'),
    monthly: limit('monthly'),
    total: limit('total'),
  }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]!
}

/** Whether `epochMs` is the first millisecond of a UTC month (the statement rollup's granularity). */
function isMonthStart(epochMs: number): boolean {
  return Number.isSafeInteger(epochMs) && periodStart('monthly', epochMs) === epochMs
}

/**
 * Runs a rollup backfill one chunk at a time until `step` reports it done,
 * yielding to the event loop between chunks like `pruneRequests`. Chunks are
 * sized to take about `BACKFILL_CHUNK_MS` each unless `chunkSize` fixes them.
 * Resolves true once done; false when `shouldStop` ended it early.
 */
async function runBackfillChunks(options: { chunkSize?: number; shouldStop?: () => boolean }, step: (size: number) => boolean): Promise<boolean> {
  const fixed = options.chunkSize === undefined ? null : Math.max(1, options.chunkSize)
  let chunkSize = fixed ?? BACKFILL_FIRST_CHUNK
  for (;;) {
    const startedAt = performance.now()
    if (step(chunkSize)) return true
    if (fixed === null) {
      const took = Math.max(1, performance.now() - startedAt)
      chunkSize = Math.min(BACKFILL_MAX_CHUNK, Math.max(BACKFILL_MIN_CHUNK, Math.round(chunkSize * Math.min(1.5, BACKFILL_CHUNK_MS / took))))
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (options.shouldStop?.()) return false
  }
}

/**
 * Durable state for the API-key gateway and its console: keys, request log,
 * the per-key ledger, and the organization around them (workspaces, members,
 * invites, presets, peer lists, management tokens, settings). SQLite in WAL
 * mode so `antseed gateway key …` commands can change keys while a gateway
 * process is serving them.
 */
export class GatewayStore {
  private readonly _db: Database.Database
  private readonly _statements = new Map<string, Database.Statement>()
  private readonly _settings = new Map<string, { raw: string | null; at: number }>()
  private readonly _touched = new Map<string, number>()
  private _auditObserver: ((record: AuditRecord) => void) | null = null
  /** Once true, stays true: every row recorded before the rollup existed has been rolled up. */
  private _rollupReady = false
  /** Tests compare the rollups with the log: true reads usage and statements from the log and the ledger, as before the rollups. */
  private _skipRollups = false
  /** Once true, stays true: every ledger row recorded before the statement rollup existed has been rolled up. */
  private _statementRollupReady = false
  /** Hours before this hold no rollup row that is all zeros (swept by `runMaintenance`). */
  private _zeroRowsSweptBefore = 0

  constructor(dataDir: string, private readonly _now: () => number = () => Date.now()) {
    const dir = gatewayDir(dataDir)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Key hashes, sessions and request bodies live here: owner-only.
    restrictMode(dir, 0o700)
    const file = join(dir, 'gateway.db')
    this._db = new Database(file, { timeout: 5000 })
    this._db.pragma('busy_timeout = 5000')
    this._enableWal()
    this._db.pragma('foreign_keys = ON')
    for (const path of [file, `${file}-wal`, `${file}-shm`]) restrictMode(path, 0o600)
    this._migrate()
  }

  /**
   * Switching a database to WAL needs it to itself, and SQLite answers
   * SQLITE_BUSY at once (no busy handler) while other processes have it
   * open, e.g. several opening an old database together: retry for a while.
   */
  private _enableWal(): void {
    const deadline = Date.now() + 5_000
    for (;;) {
      try {
        this._db.pragma('journal_mode = WAL')
        return
      } catch (error) {
        if ((error as { code?: string }).code !== 'SQLITE_BUSY' || Date.now() > deadline) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.floor(Math.random() * 20))
      }
    }
  }

  /** The underlying database; the console's auth module keeps its own tables in it. */
  get database(): Database.Database {
    return this._db
  }

  close(): void {
    this._statements.clear()
    this._db.close()
  }

  private _count(sql: string, ...params: unknown[]): number {
    return (this._stmt(sql).get(...params) as { count: number }).count
  }

  /** A prepared statement, cached by its SQL (hot paths run the same few statements on every request). */
  private _stmt(sql: string): Database.Statement {
    let statement = this._statements.get(sql)
    if (!statement) {
      if (this._statements.size >= MAX_CACHED_STATEMENTS) this._statements.clear()
      statement = this._db.prepare(sql)
      this._statements.set(sql, statement)
    }
    return statement
  }

  /**
   * Several processes (the gateway, `antseed gateway key …`) may open an old
   * database at once: the version is re-read inside an IMMEDIATE transaction,
   * which holds the write lock, so only the first one applies a migration.
   */
  private _migrate(): void {
    if ((this._db.pragma('user_version', { simple: true }) as number) >= MIGRATIONS.length) return
    this._db.transaction(() => {
      const version = this._db.pragma('user_version', { simple: true }) as number
      for (let index = version; index < MIGRATIONS.length; index += 1) {
        this._db.exec(MIGRATIONS[index]!)
        this._db.pragma(`user_version = ${index + 1}`)
      }
    }).immediate()
  }

  // ── Requests sold without an API key ────────────────────────────────────

  /** The answer that a payment was sent to be settled for, or has paid for, within the last day. */
  getSoldRequest(paymentId: string): SoldRequestRecord | null {
    const row = this._stmt(`
      SELECT payer, request_hash AS requestHash, signature, facilitator, requirements, settled_at AS settledAt, COALESCE(transaction_id, '') AS "transaction", answer
      FROM sold_answers WHERE payment_id = ? AND COALESCE(settled_at, sent_at) >= ?
    `).get(paymentId, this._now() - SOLD_REQUEST_TTL_MS) as (Omit<SoldRequestRecord, 'requirements'> & { requirements: string }) | undefined
    return row ? { ...row, requirements: JSON.parse(row.requirements) } : null
  }

  /** How long the request for such an answer could be when its payment was sent, or 0 without one. */
  getSoldInputLimit(paymentId: string): number {
    const limit = this._stmt('SELECT max_input_bytes FROM sold_answers WHERE payment_id = ? AND COALESCE(settled_at, sent_at) >= ?')
      .pluck().get(paymentId, this._now() - SOLD_REQUEST_TTL_MS) as number | undefined
    return limit ?? 0
  }

  /** The ID of an answer from the last day that waits for its payer to pay for it. */
  findUnpaidAnswer(payer: string, requestHash: string, termsHash: string): number | null {
    // Through the index of unpaid answers: SQLite would otherwise read those of all payers.
    const id = this._stmt(`
      SELECT id FROM sold_answers INDEXED BY sold_answers_unpaid
      WHERE payer = ? AND request_hash = ? AND terms_hash = ? AND created_at >= ? AND payment_id IS NULL AND settled_at IS NULL LIMIT 1
    `).pluck().get(payer, requestHash, termsHash, this._now() - SOLD_REQUEST_TTL_MS) as number | undefined
    return id ?? null
  }

  /** How many answers of the last day a payer has not paid for, as far as the gateway knows: those that are still for sale, and those whose payments can still settle. */
  countUnpaidAnswers(payer: string, termsHash: string): number {
    return this._count(`
      SELECT COUNT(*) AS count FROM sold_answers INDEXED BY sold_answers_unpaid
      WHERE payer = ? AND settled_at IS NULL AND (sent_at >= ? OR (payment_id IS NULL AND terms_hash = ? AND created_at >= ?))
    `, payer, this._now() - PAYMENT_OPEN_MS, termsHash, this._now() - SOLD_REQUEST_TTL_MS)
  }

  soldAnswerBytes(): number {
    return this._stmt('SELECT COALESCE(SUM(LENGTH(answer)), 0) FROM sold_answers').pluck().get() as number
  }

  insertUnpaidAnswer(payer: string, requestHash: string, termsHash: string, answer: Buffer): number {
    return Number(this._stmt('INSERT INTO sold_answers (payer, request_hash, terms_hash, created_at, answer) VALUES (?, ?, ?, ?, ?)')
      .run(payer, requestHash, termsHash, this._now(), answer).lastInsertRowid)
  }

  /** Keeps an unpaid answer for this payment alone, before that is sent to be settled. Throws if it is no longer for sale under these terms. */
  startAnswerPayment(payment: Pick<SoldRequestRecord, 'signature' | 'facilitator' | 'requirements'> & { answerId: number; termsHash: string; paymentId: string; maxInputBytes: number }): SoldRequestRecord {
    this._stmt('UPDATE sold_answers SET payment_id = ?, signature = ?, max_input_bytes = ?, facilitator = ?, requirements = ?, sent_at = ? WHERE id = ? AND terms_hash = ? AND payment_id IS NULL')
      .run(payment.paymentId, payment.signature, payment.maxInputBytes, payment.facilitator, JSON.stringify(payment.requirements), this._now(), payment.answerId, payment.termsHash)
    const sold = this.getSoldRequest(payment.paymentId)
    if (!sold) throw new Error('another payment buys this answer, or the routing policy has changed since it was made')
    return sold
  }

  /** Counts that a payment is sent to be settled, before it is. Returns how often it was sent by now, by any gateway on this data folder. */
  incrementAnswerPaymentAttempts(paymentId: string): number {
    const times = this._stmt('UPDATE sold_answers SET times_sent = times_sent + 1 WHERE payment_id = ? RETURNING times_sent').pluck().get(paymentId) as number | undefined
    if (!times) throw new Error('the payment buys no answer any more')
    return times
  }

  /** False when the ledger transaction has paid for another answer. It is empty if the facilitator has not named it. */
  settleAnswerPayment(paymentId: string, transaction: string): boolean {
    return this._stmt(`UPDATE OR IGNORE sold_answers SET settled_at = COALESCE(settled_at, ?), transaction_id = COALESCE(NULLIF(?, ''), transaction_id) WHERE payment_id = ?`)
      .run(this._now(), transaction, paymentId).changes > 0
  }

  /** Lets another payment buy the answer, after this one was refused. False if this one was also sent another time: it may have settled then. */
  cancelAnswerPayment(paymentId: string): boolean {
    return this._stmt('UPDATE sold_answers SET payment_id = NULL, signature = NULL, max_input_bytes = NULL, facilitator = NULL, requirements = NULL, sent_at = NULL, times_sent = 0 WHERE payment_id = ? AND times_sent = 1').run(paymentId).changes > 0
  }

  // ── Workspaces ──────────────────────────────────────────────────────────

  getWorkspace(id: string): WorkspaceRecord | null {
    const row = this._stmt('SELECT * FROM workspaces WHERE id = ? AND deleted_at IS NULL').get(id) as WorkspaceRow | undefined
    return row ? toWorkspace(row) : null
  }

  listWorkspaces(): WorkspaceRecord[] {
    const rows = this._stmt('SELECT * FROM workspaces WHERE deleted_at IS NULL ORDER BY is_default DESC, created_at, id').all() as WorkspaceRow[]
    return rows.map(toWorkspace)
  }

  defaultWorkspace(): WorkspaceRecord {
    return this.getWorkspace(DEFAULT_WORKSPACE_ID)!
  }

  workspaceForKey(keyId: string): WorkspaceRecord | null {
    const row = this._stmt('SELECT workspace_id FROM api_keys WHERE id = ?').get(keyId) as { workspace_id: string | null } | undefined
    return row?.workspace_id ? this.getWorkspace(row.workspace_id) : null
  }

  createWorkspace(input: {
    name: string
    buyerIdentity: string
    walletAddress?: string | null
    limits?: BudgetLimits
    routingPolicy?: RoutingPolicy | null
    orgRoutingPolicy?: RoutingPolicy | null
  }): WorkspaceRecord {
    const id = newId('ws')
    const limits = input.limits ?? NO_BUDGET_LIMITS
    this._stmt(`
      INSERT INTO workspaces (id, name, buyer_identity, is_default, wallet_address, daily_limit_usdc, weekly_limit_usdc, monthly_limit_usdc, total_limit_usdc, routing_policy, org_routing_policy, created_at)
      VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.name, input.buyerIdentity, input.walletAddress ?? null, limits.daily, limits.weekly, limits.monthly, limits.total,
      policyJson(input.routingPolicy), policyJson(input.orgRoutingPolicy), this._now())
    return this.getWorkspace(id)!
  }

  /** Caches the wallet address of every workspace paying with this identity. */
  setWalletAddress(buyerIdentity: string, address: string | null): void {
    this._stmt('UPDATE workspaces SET wallet_address = ? WHERE buyer_identity = ?').run(address, buyerIdentity)
  }

  updateWorkspace(id: string, patch: {
    name?: string
    limits?: Partial<BudgetLimits>
    routingPolicy?: RoutingPolicy | null
    orgRoutingPolicy?: RoutingPolicy | null
  }): WorkspaceRecord {
    const current = this.getWorkspace(id)
    if (!current) throw new Error(`Unknown workspace "${id}".`)
    const limits = { ...current.limits, ...(patch.limits ?? {}) }
    const policy = patch.routingPolicy === undefined ? current.routingPolicy : patch.routingPolicy
    const orgPolicy = patch.orgRoutingPolicy === undefined ? current.orgRoutingPolicy : patch.orgRoutingPolicy
    this._stmt(`
      UPDATE workspaces SET name = ?, daily_limit_usdc = ?, weekly_limit_usdc = ?, monthly_limit_usdc = ?, total_limit_usdc = ?, routing_policy = ?,
        org_routing_policy = ?
      WHERE id = ?
    `).run(patch.name ?? current.name, limits.daily, limits.weekly, limits.monthly, limits.total, policyJson(policy), policyJson(orgPolicy), id)
    return this.getWorkspace(id)!
  }

  /** Soft delete: history keeps pointing at it. The default workspace cannot be deleted. */
  deleteWorkspace(id: string): void {
    if (id === DEFAULT_WORKSPACE_ID) throw new Error('The Default workspace cannot be deleted.')
    this._db.transaction(() => {
      this._stmt('UPDATE workspaces SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(this._now(), id)
      this._stmt('DELETE FROM workspace_members WHERE workspace_id = ?').run(id)
    })()
  }

  /**
   * The workspace that pays with this identity, created (named after the
   * identity) when there is none. Keeps `antseed gateway key create
   * --identity/--new-identity` working.
   */
  ensureWorkspaceForIdentity(buyerIdentity: string): WorkspaceRecord {
    if (buyerIdentity === DEFAULT_BUYER_IDENTITY) return this.defaultWorkspace()
    const row = this._stmt('SELECT * FROM workspaces WHERE buyer_identity = ? AND deleted_at IS NULL ORDER BY created_at, id LIMIT 1')
      .get(buyerIdentity) as WorkspaceRow | undefined
    return row ? toWorkspace(row) : this.createWorkspace({ name: buyerIdentity, buyerIdentity })
  }

  countWorkspaceKeys(workspaceId: string, activeOnly = true): number {
    return this._count(`SELECT COUNT(*) AS count FROM api_keys WHERE workspace_id = ?${activeOnly ? " AND status = 'active'" : ''}`, workspaceId)
  }

  countWorkspaceMembers(workspaceId: string): number {
    return this._count('SELECT COUNT(*) AS count FROM workspace_members WHERE workspace_id = ?', workspaceId)
  }

  workspaceMembers(workspaceId: string): Array<{ member: MemberRecord; role: WorkspaceRole }> {
    const rows = this._stmt(`
      SELECT m.*, wm.role AS ws_role FROM workspace_members wm JOIN members m ON m.id = wm.member_id
      WHERE wm.workspace_id = ? ORDER BY m.created_at, m.id
    `).all(workspaceId) as Array<MemberRow & { ws_role: WorkspaceRole }>
    return rows.map((row) => ({ member: toMember(row), role: row.ws_role }))
  }

  setWorkspaceMember(workspaceId: string, memberId: string, role: WorkspaceRole): void {
    this._stmt(`
      INSERT INTO workspace_members (workspace_id, member_id, role) VALUES (?, ?, ?)
      ON CONFLICT (workspace_id, member_id) DO UPDATE SET role = excluded.role
    `).run(workspaceId, memberId, role)
  }

  removeWorkspaceMember(workspaceId: string, memberId: string): boolean {
    return this._stmt('DELETE FROM workspace_members WHERE workspace_id = ? AND member_id = ?').run(workspaceId, memberId).changes > 0
  }

  // ── Members ─────────────────────────────────────────────────────────────

  getMember(id: string): MemberRecord | null {
    const row = this._stmt('SELECT * FROM members WHERE id = ?').get(id) as MemberRow | undefined
    return row ? toMember(row) : null
  }

  findMemberByEmail(email: string): MemberRecord | null {
    const row = this._stmt('SELECT * FROM members WHERE lower(email) = lower(?)').get(email.trim()) as MemberRow | undefined
    return row ? toMember(row) : null
  }

  listMembers(): MemberRecord[] {
    return (this._stmt('SELECT * FROM members ORDER BY created_at, id').all() as MemberRow[]).map(toMember)
  }

  /** Workspaces (not deleted) the member belongs to, with their role. */
  memberWorkspaceRoles(memberId: string): Map<string, WorkspaceRole> {
    const rows = this._stmt(`
      SELECT wm.workspace_id, wm.role FROM workspace_members wm JOIN workspaces w ON w.id = wm.workspace_id
      WHERE wm.member_id = ? AND w.deleted_at IS NULL
    `).all(memberId) as Array<{ workspace_id: string; role: WorkspaceRole }>
    return new Map(rows.map((row) => [row.workspace_id, row.role]))
  }

  /** True once an active owner exists. */
  isSetupComplete(): boolean {
    return this._stmt("SELECT 1 FROM members WHERE org_role = 'owner' AND status = 'active' LIMIT 1").get() !== undefined
  }

  countActiveOwners(): number {
    return this._count("SELECT COUNT(*) AS count FROM members WHERE org_role = 'owner' AND status = 'active'")
  }

  /** The first owner, created when the console is claimed; admin of the Default workspace. */
  createOwner(input: { label: string; email: string | null }): MemberRecord {
    return this._db.transaction(() => {
      if (this.isSetupComplete()) throw new Error('The console already has an owner.')
      const member = this._insertMember({ label: input.label, email: input.email, orgRole: 'owner', status: 'active' })
      this.setWorkspaceMember(DEFAULT_WORKSPACE_ID, member.id, 'admin')
      return member
    })()
  }

  /** A new member; one created active (the first owner) joins now, an invited one when they use their invite. */
  private _insertMember(input: { label: string; email: string | null; orgRole: OrgRole; status: MemberStatus }): MemberRecord {
    const id = newId('mem')
    const now = this._now()
    this._stmt('INSERT INTO members (id, label, email, org_role, status, created_at, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.label, input.email?.trim() || null, input.orgRole, input.status, now, input.status === 'active' ? now : null)
    return this.getMember(id)!
  }

  updateMember(id: string, patch: {
    label?: string
    email?: string | null
    orgRole?: OrgRole
    limits?: Partial<BudgetLimits>
    routingPolicy?: RoutingPolicy | null
    maxKeys?: number | null
  }): MemberRecord {
    const current = this.getMember(id)
    if (!current) throw new Error(`Unknown member "${id}".`)
    const limits = { ...current.limits, ...(patch.limits ?? {}) }
    this._stmt(`
      UPDATE members SET label = ?, email = ?, org_role = ?, daily_limit_usdc = ?, weekly_limit_usdc = ?, monthly_limit_usdc = ?,
        total_limit_usdc = ?, routing_policy = ?, max_keys = ? WHERE id = ?
    `).run(
      patch.label ?? current.label,
      patch.email === undefined ? current.email : (patch.email?.trim() || null),
      patch.orgRole ?? current.orgRole,
      limits.daily, limits.weekly, limits.monthly, limits.total,
      policyJson(patch.routingPolicy === undefined ? current.routingPolicy : patch.routingPolicy),
      patch.maxKeys === undefined ? current.maxKeys : patch.maxKeys,
      id,
    )
    return this.getMember(id)!
  }

  setMemberStatus(id: string, status: MemberStatus): MemberRecord {
    const result = this._stmt('UPDATE members SET status = ? WHERE id = ?').run(status, id)
    if (result.changes === 0) throw new Error(`Unknown member "${id}".`)
    return this.getMember(id)!
  }

  // ── Invites ─────────────────────────────────────────────────────────────

  /**
   * Creates the invited member (status 'invited', already in its workspaces)
   * and a single-use link token, of which only the SHA-256 is stored.
   */
  createInvite(input: {
    label: string
    email: string | null
    orgRole: OrgRole
    workspaces: Array<{ workspaceId: string; role: WorkspaceRole }>
    expiresAt: number
    createdBy: string | null
  }): { invite: InviteRecord; token: string } {
    return this._db.transaction(() => {
      const member = this._insertMember({ label: input.label, email: input.email, orgRole: input.orgRole, status: 'invited' })
      for (const entry of input.workspaces) this.setWorkspaceMember(entry.workspaceId, member.id, entry.role)
      return this._insertInvite(member, input.workspaces, input)
    })()
  }

  /** An invite row for `member` and its single-use token, of which only the SHA-256 is stored. */
  private _insertInvite(
    member: MemberRecord,
    workspaces: Array<{ workspaceId: string; role: WorkspaceRole }>,
    input: { expiresAt: number; createdBy: string | null },
  ): { invite: InviteRecord; token: string } {
    const token = randomBytes(32).toString('base64url')
    const id = newId('inv')
    this._stmt(`
      INSERT INTO invites (id, token_hash, member_id, label, email, org_role, workspace_roles, created_by, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, hashApiKey(token), member.id, member.label, member.email, member.orgRole, JSON.stringify(workspaces), input.createdBy, input.expiresAt, this._now())
    return { invite: this.getInvite(id)!, token }
  }

  getInvite(id: string): InviteRecord | null {
    const row = this._stmt('SELECT * FROM invites WHERE id = ?').get(id) as InviteRow | undefined
    return row ? toInvite(row) : null
  }

  /** Invites not yet used (expired ones included, so they can be cleaned up). */
  listInvites(): InviteRecord[] {
    return (this._stmt('SELECT * FROM invites WHERE used_at IS NULL ORDER BY created_at DESC').all() as InviteRow[]).map(toInvite)
  }

  /** Deletes an unused invite and the member it created, if that member never joined. */
  deleteInvite(id: string): boolean {
    return this._db.transaction(() => {
      const invite = this.getInvite(id)
      if (!invite || invite.usedAt !== null) return false
      this._stmt('DELETE FROM invites WHERE id = ?').run(id)
      // The member the invite created goes too, unless they joined or history names them.
      const member = this.getMember(invite.memberId)
      if (member?.status === 'invited' && member.joinedAt === null && !this.memberHasHistory(member.id)) this._deleteMember(member.id)
      return true
    })()
  }

  /** True when the member is not active and never joined (`memberHasNotJoined`); console auth also checks their sign-in methods. */
  memberNeverJoined(memberId: string): boolean {
    const member = this.getMember(memberId)
    return member !== null && memberHasNotJoined(member)
  }

  /** Records that a member joined at `at` (default now), if not already: they used an invite or added a sign-in method. */
  markMemberJoined(memberId: string, at = this._now()): void {
    this._stmt('UPDATE members SET joined_at = ? WHERE id = ? AND joined_at IS NULL').run(at, memberId)
  }

  /** True when any key, request or ledger entry names the member, so deleting them would orphan history. */
  memberHasHistory(memberId: string): boolean {
    return this._stmt(`
      SELECT 1 WHERE EXISTS (SELECT 1 FROM api_keys WHERE owner_member_id = ?)
        OR EXISTS (SELECT 1 FROM gateway_requests WHERE member_id = ?)
        OR EXISTS (SELECT 1 FROM ledger_entries WHERE member_id = ?)
    `).get(memberId, memberId, memberId) !== undefined
  }

  /**
   * Deletes a member who never joined and whom no key, request or ledger
   * entry names. Their invites and workspace places go with them (cascade).
   * False when they joined, history names them, or they are unknown.
   */
  deleteUnjoinedMember(memberId: string): boolean {
    return this._db.transaction(() => {
      if (!this.memberNeverJoined(memberId) || this.memberHasHistory(memberId)) return false
      this._deleteMember(memberId)
      return true
    })()
  }

  /** Removes a member row; invites and workspace places cascade, recovery tokens and pending sign-ups are cleared. */
  private _deleteMember(memberId: string): void {
    this._stmt('DELETE FROM console_recovery_tokens WHERE member_id = ?').run(memberId)
    this._clearEnrollments(memberId)
    this._stmt('DELETE FROM members WHERE id = ?').run(memberId)
  }

  /** Pending sign-ups (console auth's enrollments) of a member, which would otherwise outlive their invite. */
  private _clearEnrollments(memberId: string): void {
    const exists = this._stmt("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'auth_enrollments'").get() !== undefined
    if (exists) this._db.prepare('DELETE FROM auth_enrollments WHERE member_id = ?').run(memberId)
  }

  /**
   * A new invite link for a member who never joined: their open invites and
   * pending sign-ups are replaced and their status goes back to 'invited'.
   * Null when they joined.
   */
  reissueInvite(memberId: string, input: { expiresAt: number; createdBy: string | null }): { invite: InviteRecord; token: string } | null {
    return this._db.transaction(() => {
      if (!this.memberNeverJoined(memberId)) return null
      const workspaces = [...this.memberWorkspaceRoles(memberId)].map(([workspaceId, role]) => ({ workspaceId, role }))
      this._stmt('DELETE FROM invites WHERE member_id = ? AND used_at IS NULL').run(memberId)
      this._clearEnrollments(memberId)
      const member = this.setMemberStatus(memberId, 'invited')
      return this._insertInvite(member, workspaces, input)
    })()
  }

  /** The invite behind a token hash while it is usable, without consuming it. */
  peekInvite(tokenHash: string, now: number): { invite: InviteRecord; member: MemberRecord } | null {
    const row = this._stmt('SELECT * FROM invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').get(tokenHash, now) as InviteRow | undefined
    if (!row) return null
    const member = this.getMember(row.member_id)
    return member && member.status === 'invited' ? { invite: toInvite(row), member } : null
  }

  /** Token hash of a member's newest live (unused, unexpired) invite, for SSO activation by email. */
  liveInviteHash(memberId: string, now: number): string | null {
    const row = this._stmt('SELECT token_hash FROM invites WHERE member_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1')
      .get(memberId, now) as { token_hash: string } | undefined
    return row?.token_hash ?? null
  }

  /** Why an invite token is not usable: already used, expired, or unknown (also for a live one). */
  inviteState(tokenHash: string, now: number): 'used' | 'expired' | 'unknown' {
    const row = this._stmt('SELECT used_at, expires_at FROM invites WHERE token_hash = ?').get(tokenHash) as { used_at: number | null; expires_at: number } | undefined
    if (!row) return 'unknown'
    if (row.used_at !== null) return 'used'
    return row.expires_at <= now ? 'expired' : 'unknown'
  }

  /** Marks the invite used and its member active; null when the token is unknown, used or expired. */
  consumeInvite(tokenHash: string, now: number): MemberRecord | null {
    return this._db.transaction(() => {
      const found = this.peekInvite(tokenHash, now)
      if (!found) return null
      this._stmt('UPDATE invites SET used_at = ? WHERE id = ?').run(now, found.invite.id)
      this.markMemberJoined(found.member.id, now)
      return this.setMemberStatus(found.member.id, 'active')
    })()
  }

  // ── Keys ────────────────────────────────────────────────────────────────

  /**
   * Creates a key in `workspaceId`, or, for callers that only name an
   * identity (the CLI), in the workspace paying with that identity.
   */
  createKey(input: {
    label: string
    buyerIdentity?: string
    workspaceId?: string
    ownerMemberId?: string | null
    limits: SpendLimits
    routingPolicy?: RoutingPolicy | null
    ownerLimits?: BudgetLimits
    ownerRoutingPolicy?: RoutingPolicy | null
    expiresAt: number | null
    topupEnabled?: boolean
  }): { key: ApiKeyRecord; secret: string } {
    let workspace: WorkspaceRecord
    if (input.workspaceId) {
      const found = this.getWorkspace(input.workspaceId)
      if (!found) throw new Error(`Unknown workspace "${input.workspaceId}".`)
      if (input.buyerIdentity && input.buyerIdentity !== found.buyerIdentity) {
        throw new Error(`Workspace "${found.name}" pays with identity "${found.buyerIdentity}", not "${input.buyerIdentity}".`)
      }
      workspace = found
    } else {
      workspace = this.ensureWorkspaceForIdentity(input.buyerIdentity ?? DEFAULT_BUYER_IDENTITY)
    }
    const generated = generateApiKey()
    const id = newKeyId()
    const limits = fullLimits(input.limits)
    const ownerLimits = input.ownerLimits ?? NO_BUDGET_LIMITS
    this._stmt(`
      INSERT INTO api_keys (id, label, key_hash, key_hint, buyer_identity, workspace_id, owner_member_id, source,
        daily_limit_usdc, weekly_limit_usdc, monthly_limit_usdc, total_limit_usdc, routing_policy,
        owner_daily_limit_usdc, owner_weekly_limit_usdc, owner_monthly_limit_usdc, owner_total_limit_usdc, owner_routing_policy,
        topup_enabled, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, input.label, generated.hash, generated.hint, workspace.buyerIdentity, workspace.id, input.ownerMemberId ?? null,
      limits.daily, limits.weekly, limits.monthly, limits.total, policyJson(input.routingPolicy),
      ownerLimits.daily, ownerLimits.weekly, ownerLimits.monthly, ownerLimits.total, policyJson(input.ownerRoutingPolicy),
      input.topupEnabled ? 1 : 0, input.expiresAt, this._now(),
    )
    return { key: this.getKey(id)!, secret: generated.secret }
  }

  /**
   * The single key `antseed tunnel start` used to take from
   * ANTSEED_TUNNEL_API_KEY becomes an unlimited key on the default identity,
   * so existing tunnel clients keep working. A changed env key replaces it.
   */
  syncEnvironmentKey(secret: string): ApiKeyRecord {
    const hash = hashApiKey(secret)
    const existing = this._stmt("SELECT id FROM api_keys WHERE source = 'tunnel-env'").get() as { id: string } | undefined
    if (existing) {
      this._stmt("UPDATE api_keys SET key_hash = ?, key_hint = ?, status = 'active', revoked_at = NULL WHERE id = ?")
        .run(hash, apiKeyHint(secret), existing.id)
      return this.getKey(existing.id)!
    }
    const id = newKeyId()
    this._stmt(`
      INSERT INTO api_keys (id, label, key_hash, key_hint, buyer_identity, workspace_id, source, created_at)
      VALUES (?, 'Tunnel key', ?, ?, ?, ?, 'tunnel-env', ?)
    `).run(id, hash, apiKeyHint(secret), DEFAULT_BUYER_IDENTITY, DEFAULT_WORKSPACE_ID, this._now())
    return this.getKey(id)!
  }

  /**
   * Revokes the ANTSEED_TUNNEL_API_KEY key once the tunnel starts without the
   * env var, so unsetting it retires the shared unlimited key. Returns the
   * revoked key, or null when there was no active one.
   */
  retireEnvironmentKey(): ApiKeyRecord | null {
    const existing = this._stmt("SELECT id FROM api_keys WHERE source = 'tunnel-env' AND status = 'active'").get() as { id: string } | undefined
    return existing ? this.revokeKey(existing.id) : null
  }

  findKeyBySecret(secret: string): ApiKeyRecord | null {
    const row = this._stmt('SELECT * FROM api_keys WHERE key_hash = ?').get(hashApiKey(secret)) as KeyRow | undefined
    return row ? toKey(row) : null
  }

  getKey(id: string): ApiKeyRecord | null {
    const row = this._stmt('SELECT * FROM api_keys WHERE id = ?').get(id) as KeyRow | undefined
    return row ? toKey(row) : null
  }

  listKeys(filter: { workspaceId?: string; ownerMemberId?: string } = {}): ApiKeyRecord[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.workspaceId) { where.push('workspace_id = ?'); params.push(filter.workspaceId) }
    if (filter.ownerMemberId) { where.push('owner_member_id = ?'); params.push(filter.ownerMemberId) }
    const sql = `SELECT * FROM api_keys ${whereClause(where)} ORDER BY created_at, id`
    return (this._stmt(sql).all(...params) as KeyRow[]).map(toKey)
  }

  countActiveKeys(): number {
    return this._count("SELECT COUNT(*) AS count FROM api_keys WHERE status = 'active'")
  }

  countActiveKeysForMember(memberId: string): number {
    return this._count("SELECT COUNT(*) AS count FROM api_keys WHERE status = 'active' AND owner_member_id = ?", memberId)
  }

  setLimits(id: string, limits: Partial<SpendLimits>): ApiKeyRecord {
    const key = this.getKey(id)
    if (!key) throw new Error(`Unknown key "${id}".`)
    const next = { ...key.limits, ...limits }
    this._stmt('UPDATE api_keys SET daily_limit_usdc = ?, weekly_limit_usdc = ?, monthly_limit_usdc = ?, total_limit_usdc = ? WHERE id = ?')
      .run(next.daily, next.weekly ?? null, next.monthly, next.total, id)
    return this.getKey(id)!
  }

  setTopupEnabled(id: string, enabled: boolean): ApiKeyRecord {
    const result = this._stmt('UPDATE api_keys SET topup_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id)
    if (result.changes === 0) throw new Error(`Unknown key "${id}".`)
    return this.getKey(id)!
  }

  updateKey(id: string, patch: {
    label?: string
    limits?: Partial<BudgetLimits>
    routingPolicy?: RoutingPolicy | null
    ownerLimits?: Partial<BudgetLimits>
    ownerRoutingPolicy?: RoutingPolicy | null
    topupEnabled?: boolean
    expiresAt?: number | null
    ownerMemberId?: string | null
  }): ApiKeyRecord {
    const key = this.getKey(id)
    if (!key) throw new Error(`Unknown key "${id}".`)
    const limits = { ...key.limits, ...(patch.limits ?? {}) }
    const ownerLimits = { ...key.ownerLimits, ...(patch.ownerLimits ?? {}) }
    this._stmt(`
      UPDATE api_keys SET label = ?, daily_limit_usdc = ?, weekly_limit_usdc = ?, monthly_limit_usdc = ?, total_limit_usdc = ?,
        routing_policy = ?, owner_daily_limit_usdc = ?, owner_weekly_limit_usdc = ?, owner_monthly_limit_usdc = ?, owner_total_limit_usdc = ?,
        owner_routing_policy = ?, topup_enabled = ?, expires_at = ?, owner_member_id = ? WHERE id = ?
    `).run(
      patch.label ?? key.label,
      limits.daily, limits.weekly, limits.monthly, limits.total,
      policyJson(patch.routingPolicy === undefined ? key.routingPolicy : patch.routingPolicy),
      ownerLimits.daily, ownerLimits.weekly, ownerLimits.monthly, ownerLimits.total,
      policyJson(patch.ownerRoutingPolicy === undefined ? key.ownerRoutingPolicy : patch.ownerRoutingPolicy),
      (patch.topupEnabled ?? key.topupEnabled) ? 1 : 0,
      patch.expiresAt === undefined ? key.expiresAt : patch.expiresAt,
      patch.ownerMemberId === undefined ? key.ownerMemberId : patch.ownerMemberId,
      id,
    )
    return this.getKey(id)!
  }

  /** New secret for the same key id; usage history, limits and policy stay. */
  rotateKey(id: string): { key: ApiKeyRecord; secret: string } {
    const generated = generateApiKey()
    const result = this._stmt("UPDATE api_keys SET key_hash = ?, key_hint = ? WHERE id = ? AND status = 'active'")
      .run(generated.hash, generated.hint, id)
    if (result.changes === 0) throw new Error(this.getKey(id) ? `Key "${id}" is revoked.` : `Unknown key "${id}".`)
    return { key: this.getKey(id)!, secret: generated.secret }
  }

  revokeKey(id: string): ApiKeyRecord {
    const result = this._stmt("UPDATE api_keys SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'")
      .run(this._now(), id)
    if (result.changes === 0 && !this.getKey(id)) throw new Error(`Unknown key "${id}".`)
    return this.getKey(id)!
  }

  /** Revokes every active key a member owns; returns their ids. */
  revokeMemberKeys(memberId: string): string[] {
    const ids = (this._stmt("SELECT id FROM api_keys WHERE owner_member_id = ? AND status = 'active'").all(memberId) as Array<{ id: string }>)
      .map((row) => row.id)
    for (const id of ids) this.revokeKey(id)
    return ids
  }

  /** Accepted video jobs whose price still counts against the caps (see GatewayAccounting). */
  listVideoCommitments(now: number): VideoCommitmentRecord[] {
    this._stmt('DELETE FROM video_commitments WHERE expires_at <= ?').run(now)
    return (this._stmt(`SELECT ${VIDEO_COMMITMENT_COLUMNS} FROM video_commitments`).all() as VideoCommitmentRow[]).map(videoCommitmentFromRow)
  }

  /** One key's stored commitments and create reservations, read only (expired ones included). */
  keyVideoCommitments(keyId: string): VideoCommitmentRecord[] {
    return (this._stmt(`SELECT ${VIDEO_COMMITMENT_COLUMNS} FROM video_commitments WHERE key_id = ?`).all(keyId) as VideoCommitmentRow[]).map(videoCommitmentFromRow)
  }

  /** Stores a commitment; with `replaces`, removes that one (a create's reservation) in the same transaction. */
  saveVideoCommitment(record: VideoCommitmentRecord, replaces?: string): void {
    this._db.transaction(() => {
      this._stmt(`INSERT OR REPLACE INTO video_commitments (job, key_id, member_id, workspace_id, amount_usdc, expires_at, delivered_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(record.job, record.keyId, record.memberId, record.workspaceId, record.amountUsdc, record.expiresAt, record.deliveredAt)
      if (replaces !== undefined && replaces !== record.job) this._stmt('DELETE FROM video_commitments WHERE job = ?').run(replaces)
    })()
  }

  deleteVideoCommitment(job: string): void {
    this._stmt('DELETE FROM video_commitments WHERE job = ?').run(job)
  }

  /** Records use at most once a minute per key (per process), so requests do not each write. */
  touchKey(id: string): void {
    const now = this._now()
    if (!this._shouldTouch(`key:${id}`, now)) return
    this._stmt('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now, id)
  }

  private _shouldTouch(id: string, now: number): boolean {
    const last = this._touched.get(id)
    if (last !== undefined && now - last < TOUCH_INTERVAL_MS && now >= last) return false
    if (this._touched.size >= MAX_TRACKED_TOUCHES) this._touched.clear()
    this._touched.set(id, now)
    return true
  }

  // ── Requests ────────────────────────────────────────────────────────────

  startRequest(input: GatewayRequestStart): void {
    // A pinned model (`<peerId>@<model>`) is recorded as the model, with the pin as the seller until the buyer reports who served it.
    const { model, peerId } = splitPinnedModel(input.model)
    this._stmt(`
      INSERT INTO gateway_requests (tag, key_id, buyer_identity, method, path, model, seller_peer_id, started_at, workspace_id, member_id, end_user, video_action, video_job_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?,
        COALESCE(?, (SELECT workspace_id FROM api_keys WHERE id = ?)),
        COALESCE(?, (SELECT owner_member_id FROM api_keys WHERE id = ?)),
        ?, ?, ?)
    `).run(
      input.tag, input.keyId, input.buyerIdentity, input.method, input.path, model, peerId, input.startedAt,
      input.workspaceId ?? null, input.keyId, input.memberId ?? null, input.keyId, input.endUser ?? null,
      input.video?.action ?? null, input.video?.jobId?.slice(0, 256) ?? null,
    )
  }

  /**
   * Requests a previous gateway process started and never finished (it was
   * stopped or crashed mid-request): marked finished as `499` with
   * `gateway_restarted`, so the request log stops showing them in flight.
   * Only rows started before `startedBefore` (this process's start) are
   * touched. They never held spend: request holds live in the gateway's
   * memory and end with its process. Returns how many were finished.
   */
  finishAbandonedRequests(startedBefore: number): number {
    // Through the index of unfinished requests: SQLite would otherwise pick the time index and read every row started before.
    return this._stmt(`
      UPDATE gateway_requests INDEXED BY gateway_requests_unfinished
      SET status = 499, finished_at = ?, error_code = 'gateway_restarted',
        error_message = 'The gateway stopped before this request finished.'
      WHERE finished_at IS NULL AND started_at < ?
    `).run(this._now(), startedBefore).changes
  }

  /** `error` is kept for failed requests (code ≤ 100, message ≤ 500 characters). */
  finishRequest(tag: string, result: { status: number; buyerRequestId: string | null; error?: RequestError | null }): void {
    this._stmt(`
      UPDATE gateway_requests SET status = ?, buyer_request_id = ?, finished_at = ?, error_code = ?, error_message = ? WHERE tag = ?
    `).run(
      result.status, result.buyerRequestId, this._now(),
      result.error?.code?.slice(0, MAX_ERROR_CODE) || null, result.error?.message?.slice(0, MAX_ERROR_MESSAGE) || null, tag,
    )
  }

  /** Seller, speed, end user and video job of a request; null fields leave what is stored. */
  recordRequestOutcome(tag: string, outcome: RequestOutcome): void {
    const router = outcome.router ?? null
    const routerPeerId = router?.peerId.toLowerCase() ?? null
    // A model pinned to a router (`<routerPeerId>@<service>`) started with the router as its seller: drop it when no seller served.
    this._stmt(`
      UPDATE gateway_requests SET
        seller_peer_id = CASE WHEN ? IS NOT NULL THEN ? WHEN ? IS NOT NULL AND seller_peer_id = ? THEN NULL ELSE seller_peer_id END,
        latency_ms = COALESCE(?, latency_ms),
        first_token_ms = COALESCE(?, first_token_ms), tokens_per_second = COALESCE(?, tokens_per_second),
        end_user = COALESCE(?, end_user), served_free = MAX(served_free, ?),
        video_job_id = COALESCE(?, video_job_id), video_price_usdc = COALESCE(?, video_price_usdc),
        video_action = CASE WHEN ? = 1 AND video_action = 'poll' THEN 'delivery' ELSE video_action END,
        router_peer_id = COALESCE(?, router_peer_id), router_service = COALESCE(?, router_service),
        router_rank = COALESCE(?, router_rank), served_model = COALESCE(?, served_model),
        route_selection = COALESCE(?, route_selection)
      WHERE tag = ?
    `).run(
      outcome.sellerPeerId ?? null, outcome.sellerPeerId ?? null, routerPeerId, routerPeerId,
      outcome.latencyMs ?? null, outcome.firstTokenMs ?? null, outcome.tokensPerSecond ?? null,
      outcome.endUser ?? null, outcome.servedFree ? 1 : 0, outcome.videoJobId?.slice(0, 256) ?? null, outcome.videoPriceUsdc ?? null, outcome.videoDelivered ? 1 : 0,
      routerPeerId, router?.service?.slice(0, 200) ?? null, router?.rank ?? null, outcome.servedModel?.slice(0, 200) ?? null,
      outcome.routeSelection ? JSON.stringify(outcome.routeSelection) : null, tag,
    )
    // Spend can reach the ledger before the response names its router and the model it served.
    if (routerPeerId) {
      this._stmt('UPDATE ledger_entries SET router_peer_id = ? WHERE request_tag = ? AND router_peer_id IS NULL').run(routerPeerId, tag)
    }
    if (outcome.servedModel) {
      this._stmt('UPDATE ledger_entries SET served_model = ? WHERE request_tag = ? AND routing_fee = 0 AND served_model IS NULL')
        .run(outcome.servedModel.slice(0, 200), tag)
    }
  }

  /**
   * The token counts the response itself reported, read by the gateway as it
   * streamed past. Usage falls back to them while (or if ever) the request
   * has no spend with token counts in the ledger, so they never add up twice.
   */
  recordResponseUsage(tag: string, usage: ResponseTokenCounts): void {
    this._stmt(`
      UPDATE gateway_requests SET usage_input_tokens = ?, usage_cached_input_tokens = ?, usage_output_tokens = ? WHERE tag = ?
    `).run(usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, tag)
  }

  /** Only called while content logging is on. */
  recordRequestContent(tag: string, content: { requestBody?: string | null; responseBody?: string | null }): void {
    this._stmt(`
      UPDATE gateway_requests SET request_body = COALESCE(?, request_body), response_body = COALESCE(?, response_body) WHERE tag = ?
    `).run(content.requestBody ?? null, content.responseBody ?? null, tag)
  }

  /** Forgets every stored request and response body; for when content logging is turned off. */
  clearRequestContent(): number {
    return this._stmt(`
      UPDATE gateway_requests SET request_body = NULL, response_body = NULL WHERE request_body IS NOT NULL OR response_body IS NOT NULL
    `).run().changes
  }

  /**
   * Drops request-log rows started before `before`, `chunkSize` rows per
   * transaction so a large backlog never holds the write lock for long. Their
   * usage stays in the hourly rollup (`usage_hourly`), which the triggers fed
   * as they were written, so reports keep counting them by the hour (a
   * partial hour at a report's edge counts what the log kept). Spend and tokens also live in the
   * ledger, which is never pruned. Does nothing until the rollup has every
   * older row (`backfillUsageRollup`): those counts would go with the rows.
   * Yields to the event loop between chunks, so requests keep flowing while a
   * backlog drains.
   */
  async pruneRequests(before: number, chunkSize = 5_000): Promise<number> {
    if (!this.usageRollupReady()) return 0
    const select = this._stmt('SELECT rowid FROM gateway_requests WHERE started_at < ? ORDER BY started_at LIMIT ?').pluck()
    const remove = this._stmt('DELETE FROM gateway_requests WHERE rowid IN (SELECT value FROM json_each(?))')
    const markPruned = this._stmt('UPDATE usage_rollup_state SET requests_pruned_before = MAX(requests_pruned_before, ?) WHERE id = 1')
    const pruneChunk = this._db.transaction(() => {
      markPruned.run(before)
      const ids = select.all(before, chunkSize) as number[]
      if (ids.length === 0) return 0
      remove.run(JSON.stringify(ids))
      return ids.length
    })
    let removed = 0
    for (;;) {
      const count = pruneChunk.immediate()
      removed += count
      if (count < chunkSize) return removed
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  // ── Usage rollup ────────────────────────────────────────────────────────

  /** Whether usage reads come from the hourly rollup: once every row recorded before it existed is in it. */
  usageRollupReady(): boolean {
    if (this._rollupReady) return true
    const state = this._rollupState()
    this._rollupReady = state.requests_cursor >= state.requests_from && state.ledger_cursor >= state.ledger_from
    return this._rollupReady
  }

  private _rollupState(): { requests_from: number; requests_cursor: number; ledger_from: number; ledger_cursor: number; requests_pruned_before: number } {
    return this._stmt('SELECT * FROM usage_rollup_state WHERE id = 1').get() as ReturnType<GatewayStore['_rollupState']>
  }

  private _readsRollup(): boolean {
    return !this._skipRollups && this.usageRollupReady()
  }

  /** @internal Runs `read` with usage and statements read from the request log and the ledger (tests compare them with the rollups). */
  withoutRollups<T>(read: () => T): T {
    this._skipRollups = true
    try {
      return read()
    } finally {
      this._skipRollups = false
    }
  }

  /**
   * Rolls up the rows recorded before the rollup existed (its triggers keep
   * every later one), one chunk per transaction (`runBackfillChunks`). Each chunk moves
   * the backfill's cursor in the same transaction, so a row is never counted
   * twice, also across restarts and several processes. Resolves true once
   * done; false when `shouldStop` ended it early (the next run resumes there).
   */
  async backfillUsageRollup(options: { chunkSize?: number; shouldStop?: () => boolean } = {}): Promise<boolean> {
    const rollRequests = this._stmt(usageRollupRequestBackfillSql())
    const rollLedger = this._stmt(usageRollupLedgerBackfillSql())
    const chunkEnd = this._stmt('SELECT started_at FROM gateway_requests WHERE started_at >= ? AND started_at < ? ORDER BY started_at LIMIT 1 OFFSET ?').pluck()
    const step = this._db.transaction((chunkSize: number): boolean => {
      const state = this._rollupState()
      if (state.ledger_cursor < state.ledger_from) {
        const end = Math.min(state.ledger_cursor + chunkSize, state.ledger_from)
        rollLedger.run(state.ledger_cursor, end)
        this._stmt('UPDATE usage_rollup_state SET ledger_cursor = ? WHERE id = 1').run(end)
        return false
      }
      if (state.requests_cursor < state.requests_from) {
        // Whole milliseconds per chunk: the triggers tell rolled-up rows by their start time.
        const next = chunkEnd.get(state.requests_cursor, state.requests_from, chunkSize) as number | undefined
        const end = next === undefined ? state.requests_from : Math.max(next, state.requests_cursor + 1)
        rollRequests.run(state.requests_cursor, end)
        this._stmt('UPDATE usage_rollup_state SET requests_cursor = ? WHERE id = 1').run(end)
        return false
      }
      return true
    })
    const done = await runBackfillChunks(options, (chunkSize) => step.immediate(chunkSize))
    if (done) this._rollupReady = true
    return done
  }

  // ── Statement rollup ────────────────────────────────────────────────────

  /** Whether statement reads come from the monthly rollup: once every ledger row recorded before it existed is in it. */
  statementRollupReady(): boolean {
    if (this._statementRollupReady) return true
    const state = this._statementRollupState()
    this._statementRollupReady = state.ledger_cursor >= state.ledger_from
    return this._statementRollupReady
  }

  private _statementRollupState(): { ledger_from: number; ledger_cursor: number } {
    return this._stmt('SELECT ledger_from, ledger_cursor FROM statement_rollup_state WHERE id = 1').get() as ReturnType<GatewayStore['_statementRollupState']>
  }

  private _readsStatementRollup(): boolean {
    return !this._skipRollups && this.statementRollupReady()
  }

  /**
   * Rolls up the ledger rows recorded before the statement rollup existed (its
   * triggers keep every later one), like `backfillUsageRollup`: one chunk per
   * transaction with the cursor moved in it (`runBackfillChunks`). Resolves
   * true once done; false when `shouldStop` ended it early (the next run
   * resumes there).
   */
  async backfillStatementRollup(options: { chunkSize?: number; shouldStop?: () => boolean } = {}): Promise<boolean> {
    const roll = this._stmt(statementRollupBackfillSql())
    const step = this._db.transaction((chunkSize: number): boolean => {
      const state = this._statementRollupState()
      if (state.ledger_cursor >= state.ledger_from) return true
      const end = Math.min(state.ledger_cursor + chunkSize, state.ledger_from)
      roll.run(state.ledger_cursor, end)
      this._stmt('UPDATE statement_rollup_state SET ledger_cursor = ? WHERE id = 1').run(end)
      return false
    })
    const done = await runBackfillChunks(options, (chunkSize) => step.immediate(chunkSize))
    if (done) this._statementRollupReady = true
    return done
  }

  /**
   * Housekeeping the gateway runs at start and hourly: the query planner's
   * statistics of the rollup (on a sample; they steer a report between its
   * time order and its key or workspace index), and rollup rows that went all
   * zeros when a request's attribution moved (a pinned seller replaced by the
   * one that served it). Only the rollup is analyzed: statistics of the log
   * and the ledger would take seconds and could change their queries' plans.
   * It also drops the answers of sold requests that nobody can get any more.
   */
  runMaintenance(): void {
    // An hour more: a payment for one may just be settling.
    this._stmt('DELETE FROM sold_answers WHERE COALESCE(settled_at, sent_at, created_at) < ?').run(this._now() - SOLD_REQUEST_TTL_MS - HOUR_MS)
    this._db.pragma(`analysis_limit = ${ANALYSIS_LIMIT}`)
    this._db.exec('ANALYZE usage_hourly')
    const before = Math.floor(this._now() / HOUR_MS) * HOUR_MS
    if (before <= this._zeroRowsSweptBefore) return
    this._stmt(`DELETE FROM usage_hourly WHERE hour_start >= ? AND hour_start < ? AND ${HOURLY_TOTALS.map((column) => `${column} = 0`).join(' AND ')}`)
      .run(this._zeroRowsSweptBefore, before)
    this._zeroRowsSweptBefore = before
  }

  /** Runs `write` in one transaction (several writes, one commit). */
  transaction<T>(write: () => T): T {
    return this._db.transaction(write)()
  }

  /**
   * How a usage read over `[from, to)` splits: whole hours from the rollup,
   * and the partial hours at either end from the log and the ledger. A
   * partial hour still reads from the rollup when that is exact: nothing was
   * recorded in the rest of the hour, and none of it was pruned.
   *
   * Pruned hours keep the hour granularity reads had before the rollup: an
   * hour a window starts in counts what the log kept from the start on, and
   * an hour it ends in counts its pruned requests whole. That last one reads
   * the hour from the rollup and takes away (`sign` -1) what the log and the
   * ledger still have after the end, so spend stays exact (the ledger is
   * never pruned).
   */
  private _usageWindow(from: number | null | undefined, to: number | null | undefined): { hours: { from: number | null; to: number | null } | null; raw: UsageRange[] } {
    const lo = from ?? null
    const hi = to ?? null
    if (lo !== null && hi !== null && hi <= lo) return { hours: null, raw: [] }
    const floor = (time: number) => Math.floor(time / HOUR_MS) * HOUR_MS
    let hoursFrom = lo
    let hoursTo = hi
    const raw: UsageRange[] = []
    if (lo !== null && lo !== floor(lo)) {
      const hour = floor(lo)
      if (hi !== null && hi <= hour + HOUR_MS) {
        return this._hourReadsWhole(hour, [[hour, lo], [hi, hour + HOUR_MS]])
          ? { hours: { from: hour, to: hour + HOUR_MS }, raw: [] }
          : { hours: null, raw: [{ from: lo, to: hi, sign: 1 }] }
      }
      if (this._hourReadsWhole(hour, [[hour, lo]])) hoursFrom = hour
      else {
        raw.push({ from: lo, to: hour + HOUR_MS, sign: 1 })
        hoursFrom = hour + HOUR_MS
      }
    }
    if (hi !== null && hi !== floor(hi)) {
      const hour = floor(hi)
      if (this._hourPruned(hour)) {
        raw.push({ from: hi, to: hour + HOUR_MS, sign: -1 })
        hoursTo = hour + HOUR_MS
      } else if (this._hourReadsWhole(hour, [[hi, hour + HOUR_MS]])) hoursTo = hour + HOUR_MS
      else {
        raw.push({ from: hour, to: hi, sign: 1 })
        hoursTo = hour
      }
    }
    const hours = hoursFrom !== null && hoursTo !== null && hoursTo <= hoursFrom ? null : { from: hoursFrom, to: hoursTo }
    return { hours, raw }
  }

  /** Whether request-log rows of `hour` may have been pruned. */
  private _hourPruned(hour: number): boolean {
    return hour < this._rollupState().requests_pruned_before
  }

  /**
   * Whether the rollup's rows for `hour` stand for it without the parts in
   * `outside`. Never for a pruned hour: what the log no longer has might lie
   * outside (its part inside is read from what the log kept, as before).
   */
  private _hourReadsWhole(hour: number, outside: Array<[number, number]>): boolean {
    if (this._hourPruned(hour)) return false
    return outside.every(([from, to]) => from >= to || !(this._stmt(`
      SELECT EXISTS (SELECT 1 FROM gateway_requests WHERE started_at >= ? AND started_at < ?)
        OR EXISTS (SELECT 1 FROM ledger_entries WHERE created_at >= ? AND created_at < ?) AS found
    `).pluck().get(from, to, from, to) as number))
  }

  /** Who a request was attributed to when it started. */
  findRequest(tag: string): {
    keyId: string
    buyerIdentity: string
    workspaceId: string | null
    memberId: string | null
    model: string | null
    endUser: string | null
    /** The video job of an accepted create, a status poll or a delivery, keyed like `videoJobKey`. */
    videoJob: string | null
    routerPeerId: string | null
    /** The model the seller served, once the response named it. */
    servedModel: string | null
  } | null {
    const row = this._stmt(`SELECT key_id, buyer_identity, workspace_id, member_id, model, end_user, path, video_action, video_job_id, router_peer_id, served_model
      FROM gateway_requests WHERE tag = ?`).get(tag) as
      { key_id: string; buyer_identity: string; workspace_id: string | null; member_id: string | null; model: string | null; end_user: string | null
        path: string; video_action: string | null; video_job_id: string | null; router_peer_id: string | null; served_model: string | null } | undefined
    return row
      ? {
        keyId: row.key_id, buyerIdentity: row.buyer_identity, workspaceId: row.workspace_id, memberId: row.member_id, model: row.model, endUser: row.end_user,
        videoJob: row.video_action === 'create' || row.video_action === 'poll' || row.video_action === 'delivery'
          ? requestVideoJob(row.path, row.video_job_id)
          : null,
        routerPeerId: row.router_peer_id,
        servedModel: row.served_model,
      }
      : null
  }

  /** The job a video create logged by this gateway was accepted as, keyed like `videoJobKey`, if it was recorded. */
  videoCreateJob(tag: string): string | null {
    const row = this._stmt("SELECT path, video_job_id FROM gateway_requests WHERE tag = ? AND video_action = 'create'").get(tag) as
      { path: string; video_job_id: string | null } | undefined
    return row ? requestVideoJob(row.path, row.video_job_id) : null
  }

  /** The buyer's price for the job a video create logged by this gateway was accepted as, if it was recorded. */
  videoCreatePrice(tag: string): number | null {
    const row = this._stmt("SELECT video_price_usdc FROM gateway_requests WHERE tag = ? AND video_action = 'create'").get(tag) as
      { video_price_usdc: number | null } | undefined
    return row?.video_price_usdc ?? null
  }

  /** Spend recorded so far on every request of one key that names a video job (its create, polls and delivery). */
  videoJobSpend(keyId: string, jobId: string): number {
    const row = this._stmt(`SELECT -COALESCE(SUM(l.amount_usdc), 0) AS spent FROM ledger_entries l
      JOIN gateway_requests r ON r.tag = l.request_tag
      WHERE l.kind = 'spend' AND r.key_id = ? AND r.video_job_id = ?`).get(keyId, jobId.slice(0, 256)) as { spent: number }
    return row.spent
  }

  /** When one key's retrieve of a video job delivered its file, if one did. */
  videoJobDeliveredAt(keyId: string, jobId: string): number | null {
    const row = this._stmt(`SELECT MIN(COALESCE(finished_at, started_at)) AS at FROM gateway_requests
      WHERE key_id = ? AND video_job_id = ? AND video_action = 'delivery'`).get(keyId, jobId.slice(0, 256)) as { at: number | null }
    return row.at
  }

  /** The spend recorded so far on one request. */
  spendForRequest(tag: string): number {
    const row = this._stmt("SELECT -COALESCE(SUM(amount_usdc), 0) AS spent FROM ledger_entries WHERE kind = 'spend' AND request_tag = ?").get(tag) as { spent: number }
    return row.spent
  }

  /** The key whose create, logged by this gateway, started the video job (jobs created before video commitments were stored). */
  findVideoJobCreator(jobId: string): string | null {
    const row = this._stmt("SELECT key_id FROM gateway_requests WHERE video_action = 'create' AND video_job_id = ? LIMIT 1").get(jobId) as { key_id: string } | undefined
    return row?.key_id ?? null
  }

  /**
   * Requests per seller since a time, with the medians of what this gateway
   * measured. The medians read the newest `PEER_STATS_SAMPLE` requests of the
   * period, so a busy gateway never loads a day of its log at once.
   */
  peerStats(sinceMs: number): Array<{ peerId: string; requests: number; latencyMsP50: number | null; firstTokenMsP50: number | null; tokensPerSecondP50: number | null }> {
    const fromLog = !this._readsRollup()
    const samples = this._stmt(`
      SELECT seller_peer_id AS peer, latency_ms AS latency, first_token_ms AS first_token, tokens_per_second AS speed FROM gateway_requests
      WHERE started_at >= ? AND seller_peer_id IS NOT NULL ${fromLog ? '' : 'ORDER BY started_at DESC LIMIT ?'}
    `).all(...(fromLog ? [sinceMs] : [sinceMs, PEER_STATS_SAMPLE])) as Array<{ peer: string; latency: number | null; first_token: number | null; speed: number | null }>
    const byPeer = new Map<string, { requests: number; latencies: number[]; firstTokens: number[]; speeds: number[] }>()
    const entry = (peer: string) => {
      let found = byPeer.get(peer)
      if (!found) {
        found = { requests: 0, latencies: [], firstTokens: [], speeds: [] }
        byPeer.set(peer, found)
      }
      return found
    }
    for (const row of samples) {
      const found = entry(row.peer)
      if (fromLog) found.requests += 1
      if (row.latency !== null) found.latencies.push(row.latency)
      if (row.first_token !== null) found.firstTokens.push(row.first_token)
      if (row.speed !== null) found.speeds.push(row.speed)
    }
    if (!fromLog) {
      const window = this._usageWindow(sinceMs, null)
      const counts: Array<{ peer: string; requests: number }> = []
      if (window.hours) {
        counts.push(...this._stmt(`
          SELECT h.seller_peer_id AS peer, SUM(h.requests) AS requests FROM usage_hourly h
          WHERE h.hour_start >= ? AND h.seller_peer_id <> '' GROUP BY h.seller_peer_id
        `).all(window.hours.from ?? 0) as Array<{ peer: string; requests: number }>)
      }
      for (const range of window.raw) {
        const rows = this._stmt(`
          SELECT seller_peer_id AS peer, COUNT(*) AS requests FROM gateway_requests
          WHERE started_at >= ? AND started_at < ? AND seller_peer_id IS NOT NULL GROUP BY seller_peer_id
        `).all(range.from, range.to) as Array<{ peer: string; requests: number }>
        counts.push(...rows.map((row) => ({ ...row, requests: row.requests * range.sign })))
      }
      for (const row of counts) entry(row.peer).requests += row.requests
    }
    return [...byPeer].filter(([, found]) => found.requests > 0).map(([peerId, found]) => ({
      peerId,
      requests: found.requests,
      latencyMsP50: median(found.latencies),
      firstTokenMsP50: median(found.firstTokens),
      tokensPerSecondP50: median(found.speeds),
    }))
  }

  /** Newest first, ordered by (startedAt, tag); pass the last row as `before` for the next page. Bodies are not read. */
  listRequests(filter: RequestLogFilter): RequestLogRow[] {
    const { where, params } = scopeSql(filter, REQUEST_COLUMNS)
    if (filter.status === 'ok') where.push('r.status IS NOT NULL AND r.status < 400')
    else if (filter.status === 'error') where.push(FAILED_SQL)
    else if (typeof filter.status === 'number') { where.push('r.status = ?'); params.push(filter.status) }
    const q = filter.q?.trim()
    if (q) {
      const pattern = `%${escapeLike(q)}%`
      const columns = ['r.model', 'r.served_model', 'k.label', 'r.end_user', 'r.tag', 'r.seller_peer_id', 'r.router_peer_id', 'r.path', 'r.error_code', 'r.error_message']
      where.push(`(${columns.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`)
      params.push(...columns.map(() => pattern))
    }
    if (filter.before) {
      where.push('(r.started_at < ? OR (r.started_at = ? AND r.tag < ?))')
      params.push(filter.before.startedAt, filter.before.startedAt, filter.before.tag)
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 50, 100_000))
    return this._requestRows(where, params, limit, false)
  }

  /** One request with its bodies; `keyIds` limits it to what the caller may see. */
  getRequest(tag: string, keyIds: readonly string[] | null = null): RequestDetailRow | null {
    const { where, params } = scopeSql({ keyIds }, REQUEST_COLUMNS)
    where.push('r.tag = ?')
    params.push(tag)
    return (this._requestRows(where, params, 1, true)[0] as RequestDetailRow | undefined) ?? null
  }

  /** The page of requests first, then one grouped ledger read for just those tags. */
  private _requestRows(where: string[], params: unknown[], limit: number, withBodies: boolean): Array<RequestLogRow | RequestDetailRow> {
    const rows = this._stmt(`
      WITH page AS (
        SELECT r.tag, r.started_at, r.finished_at, r.key_id, k.label AS key_label, COALESCE(r.workspace_id, k.workspace_id) AS ws_id,
          r.member_id, r.end_user, r.method, r.path, r.model, r.status, r.seller_peer_id, r.latency_ms, r.first_token_ms, r.tokens_per_second, r.error_code, r.error_message,
          r.served_free, r.usage_input_tokens, r.usage_cached_input_tokens, r.usage_output_tokens, r.video_action, r.video_job_id,
          r.router_peer_id, r.router_service, r.router_rank, r.served_model
          ${withBodies ? ', r.request_body, r.response_body, r.route_selection' : ''}
        FROM gateway_requests r LEFT JOIN api_keys k ON k.id = r.key_id
        ${whereClause(where)}
        ORDER BY r.started_at DESC, r.tag DESC LIMIT ?
      ),
      spend AS (
        SELECT l.request_tag AS tag, -SUM(l.amount_usdc) AS spent, SUM(l.input_tokens) AS in_tokens,
          SUM(l.cached_input_tokens) AS cached_tokens, SUM(l.output_tokens) AS out_tokens,
          -SUM(CASE WHEN l.routing_fee = 1 THEN l.amount_usdc END) AS routing_spent, SUM(l.routing_fee = 0) AS inference_entries
        FROM ledger_entries l WHERE l.kind = 'spend' AND l.request_tag IN (SELECT tag FROM page) GROUP BY l.request_tag
      )
      SELECT page.*, spend.spent, spend.routing_spent, COALESCE(spend.inference_entries, 0) AS inference_entries, COALESCE(spend.in_tokens, 0) AS in_tokens, COALESCE(spend.cached_tokens, 0) AS cached_tokens,
        COALESCE(spend.out_tokens, 0) AS out_tokens,
        (SELECT -SUM(l.amount_usdc)
          FROM gateway_requests d
          JOIN ledger_entries l ON l.kind = 'spend' AND l.request_tag = d.tag
          WHERE page.video_action = 'create' AND page.video_job_id IS NOT NULL
            AND d.video_job_id = page.video_job_id AND d.key_id = page.key_id AND d.video_action = 'delivery') AS video_charged
      FROM page LEFT JOIN spend ON spend.tag = page.tag
      ORDER BY page.started_at DESC, page.tag DESC
    `).all(...params, limit) as Array<Record<string, unknown>>
    return rows.map((row) => {
      // Ledger tokens when the spend reported any, else what the response said.
      const ledgerTokens = (row['in_tokens'] as number) + (row['cached_tokens'] as number) + (row['out_tokens'] as number) > 0
      const status = row['status'] as number | null
      const servedFree = row['served_free'] === 1
      const videoAction = row['video_action'] as VideoAction | null
      // Only a video's delivery is charged: its create and polls never wait for spend.
      const chargeable = videoAction === null || videoAction === 'delivery'
      const servedModel = row['served_model'] as string | null
      return {
      tag: row['tag'] as string,
      startedAt: row['started_at'] as number,
      finishedAt: row['finished_at'] as number | null,
      keyId: row['key_id'] as string,
      keyLabel: (row['key_label'] as string | null) ?? row['key_id'] as string,
      workspaceId: (row['ws_id'] as string | null) ?? DEFAULT_WORKSPACE_ID,
      memberId: row['member_id'] as string | null,
      endUser: row['end_user'] as string | null,
      method: row['method'] as string,
      path: row['path'] as string,
      model: row['model'] as string | null,
      status: row['status'] as number | null,
      sellerPeerId: row['seller_peer_id'] as string | null,
      servedModel: servedModel !== null && servedModel !== row['model'] ? servedModel : null,
      router: row['router_peer_id'] === null ? null : {
        peerId: row['router_peer_id'] as string,
        service: row['router_service'] as string | null,
        rank: row['router_rank'] as number | null,
      },
      latencyMs: row['latency_ms'] as number | null,
      firstTokenMs: row['first_token_ms'] as number | null,
      tokensPerSecond: row['tokens_per_second'] as number | null,
      spentUsdc: row['spent'] as number | null,
      routingSpentUsdc: row['routing_spent'] as number | null,
      inputTokens: ledgerTokens ? row['in_tokens'] as number : (row['usage_input_tokens'] as number | null) ?? 0,
      cachedInputTokens: ledgerTokens ? row['cached_tokens'] as number : (row['usage_cached_input_tokens'] as number | null) ?? 0,
      outputTokens: ledgerTokens ? row['out_tokens'] as number : (row['usage_output_tokens'] as number | null) ?? 0,
      errorCode: row['error_code'] as string | null,
      errorMessage: row['error_message'] as string | null,
      servedFree,
      // A router's fee alone is not the request's cost: the seller's spend is still to come.
      // A 424 can stand for a seller's 200 that said it failed, which the seller may charge for.
      costPending: chargeable && row['inference_entries'] === 0 && !servedFree && row['model'] !== null && (status === null || status < 400 || status === 424),
      video: videoAction === null ? null : {
        action: videoAction,
        jobId: row['video_job_id'] as string | null,
        chargedUsdc: (row['video_charged'] as number | null) ?? null,
      },
      ...(withBodies ? {
        routeSelection: storedRouteSelection(row['route_selection']),
        requestBody: row['request_body'] as string | null,
        responseBody: row['response_body'] as string | null,
      } : {}),
      }
    })
  }

  /**
   * Totals plus one row per group (each split by `splitBy` when given),
   * attributed as at request time. Request counts come from the request log
   * plus the rollups of pruned rows; spend and tokens from the ledger, and
   * the tokens of requests whose spend carries none (not reported yet, or
   * never) from the usage their responses reported.
   */
  usageReport(filter: UsageFilter, groupBy: UsageGroupBy | null, splitBy: UsageGroupBy | null = null): { totals: UsageTotalsRow; groups: UsageGroupRow[] } {
    const select = (columns: ScopeColumns): string =>
      `${groupExpression(groupBy, columns)} AS g, ${splitBy ? groupExpression(splitBy, columns) : 'NULL'} AS s`
    const requestRows: UsageRequestRow[] = []
    const tokenRows: UsageTokenRow[] = []
    let subtracted = false
    if (!this._readsRollup()) {
      this._usageRowsFromLog(filter, select, true, requestRows, tokenRows)
    } else {
      const window = this._usageWindow(filter.from, filter.to)
      if (window.hours) {
        const hourly = scopeSql({ ...filter, from: window.hours.from, to: window.hours.to }, HOURLY_FILTER_COLUMNS)
        const rows = this._stmt(`
          SELECT ${select(HOURLY_GROUP_COLUMNS)}, SUM(h.requests) AS requests, SUM(h.failed_requests) AS failed, SUM(h.spent_usdc) AS spent,
            SUM(h.input_tokens) AS input_tokens, SUM(h.cached_input_tokens) AS cached_input_tokens, SUM(h.output_tokens) AS output_tokens
          FROM usage_hourly h ${whereClause(hourly.where)} GROUP BY g, s HAVING ${HOURLY_TOTALS.map((column) => `SUM(h.${column}) <> 0`).join(' OR ')}
        `).all(...hourly.params) as Array<UsageRequestRow & UsageTokenRow>
        requestRows.push(...rows)
        tokenRows.push(...rows)
      }
      for (const range of window.raw) {
        subtracted ||= range.sign < 0
        this._usageRowsFromLog({ ...filter, from: range.from, to: range.to }, select, false, requestRows, tokenRows, range.sign)
      }
    }
    // What was taken away can leave a group (or split) with nothing in the window.
    return this._mergeUsage(groupBy, splitBy, requestRows, tokenRows, subtracted)
  }

  /**
   * Usage rows of a report read from the request log and the ledger:
   * request counts (and, with `withPruned`, those of rows pruned before the
   * rollup existed), spend and tokens, and the tokens of requests whose spend
   * carries none (not reported yet, or never) from what their responses said.
   * `sign` -1 adds them negated, to take them away from the rollup's rows.
   */
  private _usageRowsFromLog(
    filter: UsageFilter,
    select: (columns: ScopeColumns) => string,
    withPruned: boolean,
    requestRows: UsageRequestRow[],
    tokenRows: UsageTokenRow[],
    sign: 1 | -1 = 1,
  ): void {
    const requestsSigned = (rows: UsageRequestRow[]) => rows.map((row) => ({ ...row, requests: row.requests * sign, failed: row.failed * sign }))
    const tokensSigned = (rows: UsageTokenRow[]) => rows.map((row) => ({
      ...row,
      spent: (row.spent ?? 0) * sign,
      input_tokens: (row.input_tokens ?? 0) * sign,
      cached_input_tokens: row.cached_input_tokens * sign,
      output_tokens: row.output_tokens * sign,
    }))
    const req = scopeSql(filter, REQUEST_COLUMNS)
    requestRows.push(...requestsSigned(this._stmt(`
      SELECT ${select(REQUEST_COLUMNS)}, COUNT(*) AS requests, COALESCE(SUM(${FAILED_SQL}), 0) AS failed
      FROM gateway_requests r ${whereClause(req.where)} GROUP BY g, s
    `).all(...req.params) as UsageRequestRow[]))
    if (withPruned) {
      const roll = scopeSql(filter, ROLLUP_COLUMNS)
      requestRows.push(...requestsSigned(this._stmt(`
        SELECT ${select(ROLLUP_COLUMNS)}, SUM(u.requests) AS requests, SUM(u.failed_requests) AS failed
        FROM request_rollups u ${whereClause(roll.where)} GROUP BY g, s
      `).all(...roll.params) as UsageRequestRow[]))
    }
    const led = scopeSql(filter, LEDGER_COLUMNS)
    led.where.push("l.kind = 'spend'")
    tokenRows.push(...tokensSigned(this._stmt(`
      SELECT ${select(LEDGER_COLUMNS)}, COALESCE(-SUM(l.amount_usdc), 0) AS spent, COALESCE(SUM(l.input_tokens), 0) AS input_tokens,
        COALESCE(SUM(l.cached_input_tokens), 0) AS cached_input_tokens, COALESCE(SUM(l.output_tokens), 0) AS output_tokens
      FROM ledger_entries l ${whereClause(led.where)} GROUP BY g, s
    `).all(...led.params) as UsageTokenRow[]))
    const fallback = scopeSql(filter, REQUEST_COLUMNS)
    fallback.where.push(REPORTED_TOKENS_ONLY_SQL)
    tokenRows.push(...tokensSigned(this._stmt(`
      SELECT ${select(REQUEST_COLUMNS)}, SUM(r.usage_input_tokens) AS input_tokens, COALESCE(SUM(r.usage_cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(r.usage_output_tokens), 0) AS output_tokens
      FROM gateway_requests r ${whereClause(fallback.where)} GROUP BY g, s
    `).all(...fallback.params) as UsageTokenRow[]))
  }

  /** Totals plus one row per group (and split) from the rows of `usageReport`'s sources. */
  private _mergeUsage(
    groupBy: UsageGroupBy | null,
    splitBy: UsageGroupBy | null,
    requestRows: readonly UsageRequestRow[],
    tokenRows: readonly UsageTokenRow[],
    dropEmpty = false,
  ): { totals: UsageTotalsRow; groups: UsageGroupRow[] } {
    const groups = new Map<string | null, { totals: UsageTotalsRow; splits: Map<string | null, UsageTotalsRow> }>()
    const entries = (group: string | null, split: string | null): UsageTotalsRow[] => {
      let found = groups.get(group)
      if (!found) {
        found = { totals: emptyUsageTotals(), splits: new Map() }
        groups.set(group, found)
      }
      if (!splitBy) return [found.totals]
      let part = found.splits.get(split)
      if (!part) {
        part = emptyUsageTotals()
        found.splits.set(split, part)
      }
      return [found.totals, part]
    }
    for (const row of requestRows) {
      for (const target of entries(row.g, row.s)) {
        target.requests += row.requests
        target.failedRequests += row.failed
      }
    }
    for (const row of tokenRows) {
      for (const target of entries(row.g, row.s)) {
        target.spentUsdc += row.spent ?? 0
        target.inputTokens += row.input_tokens ?? 0
        target.cachedInputTokens += row.cached_input_tokens
        target.outputTokens += row.output_tokens
      }
    }
    if (dropEmpty) {
      for (const [group, entry] of groups) {
        if (isEmptyUsage(entry.totals)) groups.delete(group)
        else for (const [split, part] of entry.splits) if (isEmptyUsage(part)) entry.splits.delete(split)
      }
    }
    const totals = emptyUsageTotals()
    for (const { totals: value } of groups.values()) {
      for (const field of Object.keys(totals) as Array<keyof UsageTotalsRow>) totals[field] += value[field]
    }
    if (!groupBy) return { totals, groups: [] }
    const bySize = (a: UsageTotalsRow, b: UsageTotalsRow): number => b.spentUsdc - a.spentUsdc || b.requests - a.requests
    const list: UsageGroupRow[] = [...groups].map(([group, entry]) => ({
      group,
      ...entry.totals,
      ...(splitBy ? { splits: capUserGroups(splitBy, [...entry.splits].map(([split, part]) => ({ group: split, ...part })).sort(bySize)) } : {}),
    }))
    if (isTimeGrouping(groupBy)) list.sort((a, b) => String(a.group).localeCompare(String(b.group)))
    else list.sort(bySize)
    return { totals, groups: capUserGroups(groupBy, list) }
  }

  // ── x402 top-ups handed to relayers ─────────────────────────────────────

  /**
   * Record a payment as pending before it is handed on; false when one with the same network, payer
   * and nonce is already recorded (that record, and the key in it, stays).
   */
  insertTopupPayment(record: Omit<TopupPaymentRecord, 'status' | 'transactionHash' | 'reason' | 'checkedAt' | 'settledAt'>): boolean {
    const result = this._stmt(`
      INSERT OR IGNORE INTO topup_payments
        (network, payer, nonce, key_id, buyer_identity, pay_to, amount_usdc, valid_before, from_block, signature_hash, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      record.network, record.payer.toLowerCase(), record.nonce.toLowerCase(), record.keyId, record.buyerIdentity,
      record.payTo, record.amountUsdc, record.validBefore, record.fromBlock, record.signatureHash.toLowerCase(), record.createdAt,
    )
    return result.changes > 0
  }

  getTopupPayment(network: string, payer: string, nonce: string): TopupPaymentRecord | null {
    const row = this._stmt('SELECT * FROM topup_payments WHERE network = ? AND payer = ? AND nonce = ?')
      .get(network, payer.toLowerCase(), nonce.toLowerCase()) as TopupPaymentRow | undefined
    return row ? toTopupPayment(row) : null
  }

  /** One network's pending payments, those read from the chain longest ago first, so none waits behind others forever. */
  pendingTopupPayments(network: string, limit = 100): TopupPaymentRecord[] {
    return (this._stmt(`
      SELECT * FROM topup_payments WHERE status = 'pending' AND network = ?
      ORDER BY COALESCE(checked_at, 0), created_at LIMIT ?
    `).all(network, limit) as TopupPaymentRow[]).map(toTopupPayment)
  }

  /** Note that the chain was read for a pending payment. */
  markTopupPaymentChecked(record: Pick<TopupPaymentRecord, 'network' | 'payer' | 'nonce'>, at = this._now()): void {
    this._stmt("UPDATE topup_payments SET checked_at = ? WHERE network = ? AND payer = ? AND nonce = ? AND status = 'pending'")
      .run(at, record.network, record.payer.toLowerCase(), record.nonce.toLowerCase())
  }

  /**
   * Settle a pending payment; a settled one never changes again. A paid one is booked to the ledger
   * in the same transaction (`credit`), so it is never paid and unbooked: when the credit cannot be
   * written, the payment stays pending. False when it was not pending.
   */
  settleTopupPayment(
    record: Pick<TopupPaymentRecord, 'network' | 'payer' | 'nonce'>,
    outcome: { status: 'paid'; transactionHash: string; credit: LedgerEntryInput } | { status: 'not_paid'; reason: TopupNotPaidReason },
    at = this._now(),
  ): boolean {
    return this._db.transaction(() => {
      const result = this._stmt(`
        UPDATE topup_payments SET status = ?, transaction_hash = ?, reason = ?, settled_at = ?
        WHERE network = ? AND payer = ? AND nonce = ? AND status = 'pending'
      `).run(
        outcome.status, outcome.status === 'paid' ? outcome.transactionHash : null, outcome.status === 'not_paid' ? outcome.reason : null, at,
        record.network, record.payer.toLowerCase(), record.nonce.toLowerCase(),
      )
      if (result.changes === 0) return false
      if (outcome.status === 'paid') this.recordLedgerEntry(outcome.credit)
      return true
    })()
  }

  /** Forget a pending payment that was never handed on, so the same payment can be sent again. */
  deleteUnsentTopupPayment(record: Pick<TopupPaymentRecord, 'network' | 'payer' | 'nonce'>): void {
    this._stmt("DELETE FROM topup_payments WHERE network = ? AND payer = ? AND nonce = ? AND status = 'pending'")
      .run(record.network, record.payer.toLowerCase(), record.nonce.toLowerCase())
  }

  // ── Ledger ──────────────────────────────────────────────────────────────

  /**
   * Returns false when the entry was already recorded (same externalRef).
   * The entry is attributed to the workspace, member, model and end user of
   * its request (or, without one, of its key as it is now) unless given.
   */
  recordLedgerEntry(entry: LedgerEntryInput): boolean {
    if (!Number.isSafeInteger(entry.amountUsdc) || entry.amountUsdc < 0) {
      throw new Error('Ledger amounts are non-negative integer USDC base units; the kind sets the sign.')
    }
    const signed = entry.kind === 'spend' ? -entry.amountUsdc : entry.amountUsdc
    const request = entry.requestTag ? this.findRequest(entry.requestTag) : null
    const key = request ? null : this.getKey(entry.keyId)
    const workspaceId = entry.workspaceId ?? request?.workspaceId ?? key?.workspaceId ?? null
    let memberId = entry.memberId
    if (memberId === undefined) memberId = request ? request.memberId : key?.ownerMemberId ?? null
    const result = this._stmt(`
      INSERT OR IGNORE INTO ledger_entries
        (kind, key_id, buyer_identity, amount_usdc, external_ref, request_tag, seller_peer_id,
         input_tokens, cached_input_tokens, output_tokens, note, created_at, workspace_id, member_id, model, end_user, routing_fee, router_peer_id, served_model)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.kind, entry.keyId, entry.buyerIdentity, signed, entry.externalRef,
      entry.requestTag ?? null, entry.sellerPeerId ?? null,
      entry.inputTokens ?? 0, entry.cachedInputTokens ?? 0, entry.outputTokens ?? 0,
      entry.note ?? null, entry.createdAt,
      workspaceId, memberId, splitPinnedModel(entry.model ?? request?.model ?? null).model, entry.endUser ?? request?.endUser ?? null,
      entry.routingFee ? 1 : 0,
      // A ranking fee is paid to the router itself, before the response names it.
      request?.routerPeerId ?? (entry.routingFee ? entry.sellerPeerId?.toLowerCase() ?? null : null),
      entry.routingFee ? null : request?.servedModel ?? null,
    )
    return result.changes > 0
  }

  /** A key's spend for the periods `antseed gateway key` shows. */
  periodSpend(keyId: string, now = this._now()): Record<LimitPeriod, number> {
    const all = this.spendByPeriod({ keyId }, now)
    return Object.fromEntries(LIMIT_PERIODS.map((period) => [period, all[period]])) as Record<LimitPeriod, number>
  }

  /**
   * Settled spend per budget period of a key, member or workspace, as
   * attributed when it was spent. Only `periods` are summed (the rest are 0),
   * in one indexed query.
   */
  spendByPeriod(scope: BudgetScope, now = this._now(), periods: readonly BudgetPeriod[] = BUDGET_PERIODS): BudgetSpend {
    const spend: BudgetSpend = { daily: 0, weekly: 0, monthly: 0, total: 0 }
    if (periods.length === 0) return spend
    // Read from the rollups the ledger trigger keeps (see migration v3):
    // the lifetime total is one row, a dated period at most 31 daily rows,
    // however long the ledger grows. Periods start at UTC midnight, so they
    // align with the daily rows.
    const { kind, id } = budgetScopeRow(scope)
    if (periods.includes('total')) {
      const row = this._stmt('SELECT total_usdc FROM spend_totals WHERE scope_kind = ? AND scope_id = ?').get(kind, id) as { total_usdc: number } | undefined
      spend.total = row?.total_usdc ?? 0
    }
    const dated = periods.filter((period) => period !== 'total')
    if (dated.length > 0) {
      const starts = dated.map((period) => periodStart(period, now))
      const row = this._stmt(`
        SELECT ${dated.map((_, index) => `COALESCE(SUM(CASE WHEN day_start >= ? THEN amount_usdc ELSE 0 END), 0) AS p${index}`).join(', ')}
        FROM spend_daily WHERE scope_kind = ? AND scope_id = ? AND day_start >= ?
      `).get(...starts, kind, id, Math.min(...starts)) as Record<string, number>
      dated.forEach((period, index) => { spend[period] = row[`p${index}`] ?? 0 })
    }
    return spend
  }

  /**
   * A key's usage per model (the one that served it, else the one asked
   * for), for comparing with retail prices: metered spend
   * and tokens from the ledger, plus the tokens responses reported where no
   * spend was metered (free requests). Rows without a model are left out.
   * The reported tokens come from the request log, so requests pruned from it
   * no longer count theirs. `requests` counts requests, not ledger entries: a
   * request metered in several spend entries, or in both the ledger and the
   * log, counts once.
   */
  usageByModel(keyId: string): ModelUsage[] {
    return this.usageByModelForKeys([keyId])
  }

  /**
   * `usageByModel` summed over `keyIds` in one batched read per source (the
   * retired keys an app's history spans). Requests are counted per key before
   * the sum, so request tags from different keys are never merged.
   */
  usageByModelForKeys(keyIds: readonly string[]): ModelUsage[] {
    if (keyIds.length === 0) return []
    const ids = JSON.stringify(keyIds)
    const byModel = new Map<string, ModelUsage>()
    const add = (model: string, row: Omit<ModelUsage, 'model'>) => {
      const current = byModel.get(model) ?? { model, amountUsdc: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0 }
      byModel.set(model, {
        model,
        amountUsdc: current.amountUsdc + row.amountUsdc,
        inputTokens: current.inputTokens + row.inputTokens,
        cachedInputTokens: current.cachedInputTokens + row.cachedInputTokens,
        outputTokens: current.outputTokens + row.outputTokens,
        requests: current.requests + row.requests,
      })
    }
    if (this._readsRollup()) {
      // Per key first, as below: a key's negative net spend on a model never cancels another key's.
      const rows = this._stmt(`
        SELECT COALESCE(NULLIF(h.served_model, ''), h.model) AS model, SUM(h.spent_usdc) AS amount, SUM(h.input_tokens) AS input_tokens,
          SUM(h.cached_input_tokens) AS cached_input_tokens, SUM(h.output_tokens) AS output_tokens, SUM(h.billed_requests) AS requests
        FROM usage_hourly h WHERE h.key_id IN (SELECT value FROM json_each(?)) AND (h.served_model <> '' OR h.model <> '')
        GROUP BY h.key_id, 1
      `).all(ids) as Array<{ model: string; amount: number; input_tokens: number; cached_input_tokens: number; output_tokens: number; requests: number }>
      for (const row of rows) {
        add(row.model, {
          amountUsdc: Math.max(0, row.amount), inputTokens: row.input_tokens, cachedInputTokens: row.cached_input_tokens, outputTokens: row.output_tokens, requests: row.requests,
        })
      }
      return [...byModel.values()].filter((usage) => usage.requests > 0 || usage.amountUsdc > 0 || usage.inputTokens + usage.cachedInputTokens + usage.outputTokens > 0)
    }
    const ledger = this._stmt(`
      SELECT COALESCE(served_model, model) AS model, COALESCE(-SUM(amount_usdc), 0) AS amount, COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens
      FROM ledger_entries WHERE key_id IN (SELECT value FROM json_each(?)) AND kind = 'spend' AND COALESCE(served_model, model) IS NOT NULL
      GROUP BY key_id, COALESCE(served_model, model)
    `).all(ids) as Array<{ model: string; amount: number; input_tokens: number; cached_input_tokens: number; output_tokens: number }>
    const reported = this._stmt(`
      SELECT COALESCE(r.served_model, r.model) AS model, COALESCE(SUM(r.usage_input_tokens), 0) AS input_tokens,
             COALESCE(SUM(r.usage_cached_input_tokens), 0) AS cached_input_tokens,
             COALESCE(SUM(r.usage_output_tokens), 0) AS output_tokens
      FROM gateway_requests r
      WHERE r.key_id IN (SELECT value FROM json_each(?)) AND COALESCE(r.served_model, r.model) IS NOT NULL AND ${REPORTED_TOKENS_ONLY_SQL}
      GROUP BY r.key_id, COALESCE(r.served_model, r.model)
    `).all(ids) as Array<{ model: string; input_tokens: number; cached_input_tokens: number; output_tokens: number }>
    // Distinct requests per key and model over both sources; a spend entry
    // without a request tag stands for its own request.
    const counted = this._stmt(`
      SELECT model, COUNT(DISTINCT request) AS requests FROM (
        SELECT key_id, COALESCE(served_model, model) AS model, COALESCE(request_tag, 'entry:' || external_ref) AS request
        FROM ledger_entries WHERE key_id IN (SELECT value FROM json_each(?)) AND kind = 'spend' AND COALESCE(served_model, model) IS NOT NULL
        UNION
        SELECT r.key_id AS key_id, COALESCE(r.served_model, r.model) AS model, r.tag AS request
        FROM gateway_requests r
        WHERE r.key_id IN (SELECT value FROM json_each(?)) AND COALESCE(r.served_model, r.model) IS NOT NULL AND ${REPORTED_TOKENS_ONLY_SQL}
      ) GROUP BY key_id, model
    `).all(ids, ids) as Array<{ model: string; requests: number }>
    const none = { amountUsdc: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0 }
    for (const row of ledger) add(row.model, { ...none, amountUsdc: Math.max(0, row.amount), inputTokens: row.input_tokens, cachedInputTokens: row.cached_input_tokens, outputTokens: row.output_tokens })
    for (const row of reported) add(row.model, { ...none, inputTokens: row.input_tokens, cachedInputTokens: row.cached_input_tokens, outputTokens: row.output_tokens })
    for (const row of counted) add(row.model, { ...none, requests: row.requests })
    return [...byModel.values()]
  }

  usageStats(keyId: string, since = 0): KeyUsageStats {
    if (!this._readsRollup()) return this._keyUsageFromLog(keyId, since, null, true)
    const window = this._usageWindow(since, null)
    const usage: KeyUsageStats = { requests: 0, failedRequests: 0, spentUsdc: 0, creditedUsdc: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
    if (window.hours) {
      const row = this._stmt(`
        SELECT COALESCE(SUM(CASE WHEN h.model <> '' THEN h.requests ELSE 0 END), 0) AS requests,
          COALESCE(SUM(CASE WHEN h.model <> '' THEN h.failed_requests ELSE 0 END), 0) AS failed,
          COALESCE(SUM(h.spent_usdc), 0) AS spent, COALESCE(SUM(h.credited_usdc), 0) AS credited, COALESCE(SUM(h.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(h.cached_input_tokens), 0) AS cached_input_tokens, COALESCE(SUM(h.output_tokens), 0) AS output_tokens
        FROM usage_hourly h WHERE h.key_id = ? AND h.hour_start >= ?
      `).get(keyId, window.hours.from ?? 0) as { requests: number; failed: number; spent: number; credited: number; input_tokens: number; cached_input_tokens: number; output_tokens: number }
      addKeyUsage(usage, {
        requests: row.requests, failedRequests: row.failed, spentUsdc: row.spent, creditedUsdc: row.credited,
        inputTokens: row.input_tokens, cachedInputTokens: row.cached_input_tokens, outputTokens: row.output_tokens,
      })
    }
    for (const range of window.raw) addKeyUsage(usage, this._keyUsageFromLog(keyId, range.from, range.to, false), range.sign)
    return usage
  }

  /** `usageStats` over `[from, to)` read from the request log and the ledger (with `withPruned`, also pruned request counts). */
  private _keyUsageFromLog(keyId: string, from: number, to: number | null, withPruned: boolean): KeyUsageStats {
    const until = to ?? Number.MAX_SAFE_INTEGER
    const requests = this._stmt(`
      SELECT COUNT(*) AS requests, COALESCE(SUM(${FAILED_SQL}), 0) AS failed
      FROM gateway_requests r WHERE r.key_id = ? AND r.started_at >= ? AND r.started_at < ? AND ${MODEL_REQUEST_SQL}
    `).get(keyId, from, until) as { requests: number; failed: number }
    const rolled = withPruned
      ? this._stmt(`
        SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(failed_requests), 0) AS failed
        FROM request_rollups r WHERE key_id = ? AND hour_start >= ? AND hour_start < ? AND ${MODEL_REQUEST_SQL}
      `).get(keyId, from, until) as { requests: number; failed: number }
      : { requests: 0, failed: 0 }
    const ledger = this._stmt(`
      SELECT COALESCE(-SUM(CASE WHEN kind = 'spend' THEN amount_usdc ELSE 0 END), 0) AS spent,
             COALESCE(SUM(CASE WHEN kind = 'credit' THEN amount_usdc ELSE 0 END), 0) AS credited,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens
      FROM ledger_entries WHERE key_id = ? AND created_at >= ? AND created_at < ?
    `).get(keyId, from, until) as { spent: number; credited: number; input_tokens: number; cached_input_tokens: number; output_tokens: number }
    // As in the usage report, requests without metered tokens count the response's own.
    const reported = this._stmt(`
      SELECT COALESCE(SUM(r.usage_input_tokens), 0) AS input_tokens,
             COALESCE(SUM(r.usage_cached_input_tokens), 0) AS cached_input_tokens,
             COALESCE(SUM(r.usage_output_tokens), 0) AS output_tokens
      FROM gateway_requests r
      WHERE r.key_id = ? AND r.started_at >= ? AND r.started_at < ? AND ${REPORTED_TOKENS_ONLY_SQL}
    `).get(keyId, from, until) as { input_tokens: number; cached_input_tokens: number; output_tokens: number }
    return {
      requests: requests.requests + rolled.requests,
      failedRequests: requests.failed + rolled.failed,
      spentUsdc: ledger.spent,
      creditedUsdc: ledger.credited,
      inputTokens: ledger.input_tokens + reported.input_tokens,
      cachedInputTokens: ledger.cached_input_tokens + reported.cached_input_tokens,
      outputTokens: ledger.output_tokens + reported.output_tokens,
    }
  }

  /** Which of `keyIds` name a key (revoked ones included), in one query. */
  existingKeyIds(keyIds: readonly string[]): Set<string> {
    if (keyIds.length === 0) return new Set()
    const rows = this._stmt('SELECT id FROM api_keys WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(keyIds)) as Array<{ id: string }>
    return new Set(rows.map((row) => row.id))
  }

  /**
   * Lifetime requests and spend, plus spend since `since`, for many keys in
   * one grouped query per table (rather than `usageStats` per key). Every
   * id asked for gets an entry.
   */
  keyUsageSummaries(keyIds: readonly string[], since: number): Map<string, KeyUsageSummary> {
    const summaries = new Map<string, KeyUsageSummary>(keyIds.map((id) => [id, { requests: 0, spentUsdc: 0, spentSinceUsdc: 0 }]))
    if (keyIds.length === 0) return summaries
    const ids = JSON.stringify(keyIds)
    if (this._readsRollup()) {
      const window = this._usageWindow(since, null)
      const rows = this._stmt(`
        SELECT h.key_id, SUM(CASE WHEN h.model <> '' THEN h.requests ELSE 0 END) AS requests, SUM(h.spent_usdc) AS spent,
          SUM(CASE WHEN h.hour_start >= ? THEN h.spent_usdc ELSE 0 END) AS spent_since
        FROM usage_hourly h WHERE h.key_id IN (SELECT value FROM json_each(?)) GROUP BY h.key_id
      `).all(window.hours?.from ?? 0, ids) as Array<{ key_id: string; requests: number; spent: number; spent_since: number }>
      for (const row of rows) {
        const summary = summaries.get(row.key_id)
        if (!summary) continue
        summary.requests = row.requests
        summary.spentUsdc = row.spent
        summary.spentSinceUsdc = window.hours ? row.spent_since : 0
      }
      for (const range of window.raw) {
        const spent = this._stmt(`
          SELECT key_id, -SUM(amount_usdc) AS spent FROM ledger_entries
          WHERE key_id IN (SELECT value FROM json_each(?)) AND kind = 'spend' AND created_at >= ? AND created_at < ? GROUP BY key_id
        `).all(ids, range.from, range.to) as Array<{ key_id: string; spent: number }>
        for (const row of spent) {
          const summary = summaries.get(row.key_id)
          if (summary) summary.spentSinceUsdc += row.spent * range.sign
        }
      }
      return summaries
    }
    const requests = this._stmt(`
      SELECT key_id, COUNT(*) AS requests FROM gateway_requests r
      WHERE key_id IN (SELECT value FROM json_each(?)) AND ${MODEL_REQUEST_SQL} GROUP BY key_id
    `).all(ids) as Array<{ key_id: string; requests: number }>
    const rolled = this._stmt(`
      SELECT key_id, SUM(requests) AS requests FROM request_rollups r
      WHERE key_id IN (SELECT value FROM json_each(?)) AND ${MODEL_REQUEST_SQL} GROUP BY key_id
    `).all(ids) as Array<{ key_id: string; requests: number }>
    for (const row of [...requests, ...rolled]) {
      const summary = summaries.get(row.key_id)
      if (summary) summary.requests += row.requests
    }
    const spend = this._stmt(`
      SELECT key_id, -SUM(amount_usdc) AS spent, -SUM(CASE WHEN created_at >= ? THEN amount_usdc ELSE 0 END) AS spent_since
      FROM ledger_entries WHERE key_id IN (SELECT value FROM json_each(?)) AND kind = 'spend' GROUP BY key_id
    `).all(since, ids) as Array<{ key_id: string; spent: number; spent_since: number }>
    for (const row of spend) {
      const summary = summaries.get(row.key_id)
      if (!summary) continue
      summary.spentUsdc = row.spent
      summary.spentSinceUsdc = row.spent_since
    }
    return summaries
  }

  // ── Peer lists ──────────────────────────────────────────────────────────

  listPeerLists(): PeerListRecord[] {
    return (this._stmt('SELECT * FROM peer_lists ORDER BY created_at, id').all() as Array<Record<string, unknown>>).map(toPeerList)
  }

  getPeerList(id: string): PeerListRecord | null {
    const row = this._stmt('SELECT * FROM peer_lists WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? toPeerList(row) : null
  }

  createPeerList(input: { name: string; description: string | null; peerIds: string[] }): PeerListRecord {
    const id = newId('pl')
    this._stmt('INSERT INTO peer_lists (id, name, description, peer_ids, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, input.name, input.description, JSON.stringify(input.peerIds), this._now())
    return this.getPeerList(id)!
  }

  updatePeerList(id: string, patch: { name?: string; description?: string | null; peerIds?: string[] }): PeerListRecord {
    const current = this.getPeerList(id)
    if (!current) throw new Error(`Unknown peer list "${id}".`)
    this._stmt('UPDATE peer_lists SET name = ?, description = ?, peer_ids = ? WHERE id = ?').run(
      patch.name ?? current.name,
      patch.description === undefined ? current.description : patch.description,
      JSON.stringify(patch.peerIds ?? current.peerIds),
      id,
    )
    return this.getPeerList(id)!
  }

  deletePeerList(id: string): boolean {
    return this._stmt('DELETE FROM peer_lists WHERE id = ?').run(id).changes > 0
  }

  // ── Presets ─────────────────────────────────────────────────────────────

  listPresets(): PresetRecord[] {
    return (this._stmt('SELECT * FROM presets ORDER BY created_at, id').all() as Array<Record<string, unknown>>).map(toPreset)
  }

  getPreset(id: string): PresetRecord | null {
    const row = this._stmt('SELECT * FROM presets WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? toPreset(row) : null
  }

  /**
   * An org-wide preset wins over a workspace's own with the same slug, so a
   * workspace admin cannot replace an org-mandated preset (and its system
   * prompt) for their workspace.
   */
  findPresetBySlug(slug: string, workspaceId: string | null): PresetRecord | null {
    const row = this._stmt(`
      SELECT * FROM presets WHERE slug = ? AND (workspace_id IS NULL OR workspace_id = ?)
      ORDER BY workspace_id IS NOT NULL LIMIT 1
    `).get(slug, workspaceId) as Record<string, unknown> | undefined
    return row ? toPreset(row) : null
  }

  createPreset(input: Omit<PresetRecord, 'id' | 'createdAt'>): PresetRecord {
    const id = newId('pre')
    this._stmt(`
      INSERT INTO presets (id, slug, name, workspace_id, model, routing_policy, system_prompt, params, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.slug, input.name, input.workspaceId, input.model, policyJson(input.routingPolicy), input.systemPrompt,
      JSON.stringify(input.params ?? {}), this._now())
    return this.getPreset(id)!
  }

  updatePreset(id: string, patch: Partial<Omit<PresetRecord, 'id' | 'createdAt' | 'workspaceId'>>): PresetRecord {
    const current = this.getPreset(id)
    if (!current) throw new Error(`Unknown preset "${id}".`)
    const next = { ...current, ...patch }
    this._stmt(`
      UPDATE presets SET slug = ?, name = ?, model = ?, routing_policy = ?, system_prompt = ?, params = ? WHERE id = ?
    `).run(next.slug, next.name, next.model, policyJson(next.routingPolicy), next.systemPrompt, JSON.stringify(next.params ?? {}), id)
    return this.getPreset(id)!
  }

  deletePreset(id: string): boolean {
    return this._stmt('DELETE FROM presets WHERE id = ?').run(id).changes > 0
  }

  // ── Management tokens ───────────────────────────────────────────────────

  /**
   * `createdBy` is the creating member's id (null from the CLI); the token
   * stops working when that member is no longer an active admin or owner.
   * `expiresAt` null never expires.
   */
  createAdminToken(input: { label: string; scope: 'admin' | 'read'; createdBy: string | null; expiresAt?: number | null }): { token: AdminTokenRecord; secret: string } {
    const secret = `${ADMIN_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const id = newId('tok')
    this._stmt('INSERT INTO admin_tokens (id, label, token_hash, hint, scope, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.label, hashApiKey(secret), apiKeyHint(secret), input.scope, input.createdBy, input.expiresAt ?? null, this._now())
    return { token: this.getAdminToken(id)!, secret }
  }

  getAdminToken(id: string): AdminTokenRecord | null {
    const row = this._stmt('SELECT * FROM admin_tokens WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? toAdminToken(row) : null
  }

  listAdminTokens(): AdminTokenRecord[] {
    return (this._stmt('SELECT * FROM admin_tokens WHERE revoked_at IS NULL ORDER BY created_at, id').all() as Array<Record<string, unknown>>)
      .map(toAdminToken)
  }

  /** Active token for a presented secret (hash lookup). */
  findAdminTokenBySecret(secret: string): AdminTokenRecord | null {
    const row = this._stmt('SELECT * FROM admin_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(hashApiKey(secret)) as Record<string, unknown> | undefined
    return row ? toAdminToken(row) : null
  }

  /** Like `touchKey`: at most once a minute per token. */
  touchAdminToken(id: string): void {
    const now = this._now()
    if (!this._shouldTouch(`token:${id}`, now)) return
    this._stmt('UPDATE admin_tokens SET last_used_at = ? WHERE id = ?').run(now, id)
  }

  revokeAdminToken(id: string): boolean {
    return this._stmt('UPDATE admin_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(this._now(), id).changes > 0
  }

  /** Revokes every token a member created (when they are disabled or lose admin); returns their ids. */
  revokeAdminTokensCreatedBy(memberId: string): string[] {
    const rows = this._stmt('SELECT id FROM admin_tokens WHERE created_by = ? AND revoked_at IS NULL').all(memberId) as Array<{ id: string }>
    const now = this._now()
    const revoke = this._stmt('UPDATE admin_tokens SET revoked_at = ? WHERE id = ?')
    this._db.transaction(() => { for (const row of rows) revoke.run(now, row.id) })()
    return rows.map((row) => row.id)
  }

  // ── Audit log ───────────────────────────────────────────────────────────

  /**
   * Appends one audit entry. Every mutating console action calls this:
   *
   *   deps.store.recordAudit({ actor, action, target, details, ip })
   *
   * `actor` comes from `auditActor(store, principal)` in console-api/access.ts
   * (`{ kind: 'cli', id: null }` from CLI commands), `ip` from
   * `clientIp(request)`. `details` must never contain secrets.
   */
  recordAudit(input: AuditInput): AuditRecord {
    const record = this._insertAudit(input)
    try {
      this._auditObserver?.(record)
    } catch {
      // An observer never affects the action it observes.
    }
    return record
  }

  /**
   * Called after every audit entry this store writes. The running gateway
   * uses it for its setup-funnel telemetry (`telemetry/gateway.ts`).
   */
  setAuditObserver(observer: ((record: AuditRecord) => void) | null): void {
    this._auditObserver = observer
  }

  private _insertAudit(input: AuditInput): AuditRecord {
    const id = newId('aud')
    const at = this._now()
    this._stmt(`
      INSERT INTO audit_log (id, at, actor_kind, actor_id, actor_label, action, target_kind, target_id, target_label, details, ip)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, at, input.actor.kind, input.actor.id, input.actor.label ?? null, input.action,
      input.target?.kind ?? null, input.target?.id ?? null, input.target?.label ?? null,
      JSON.stringify(input.details ?? {}), input.ip ?? null)
    return {
      id,
      at,
      actor: { kind: input.actor.kind, id: input.actor.id, label: input.actor.label ?? null },
      action: input.action,
      target: input.target ? { kind: input.target.kind, id: input.target.id, label: input.target.label ?? null } : null,
      details: input.details ?? {},
      ip: input.ip ?? null,
    }
  }

  /** Newest first. `before` is the opaque cursor returned as `nextBefore`. */
  listAudit(filter: { before?: string | null; limit?: number; actorId?: string | null; action?: string | null } = {}): { entries: AuditRecord[]; nextBefore: string | null } {
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)))
    const where: string[] = []
    const params: unknown[] = []
    const before = filter.before ? Number.parseInt(filter.before, 10) : NaN
    if (Number.isFinite(before)) { where.push('seq < ?'); params.push(before) }
    if (filter.actorId) { where.push('actor_id = ?'); params.push(filter.actorId) }
    if (filter.action) {
      // "key" matches "key" and "key.*"
      where.push("(action = ? OR action LIKE ? ESCAPE '\\')")
      params.push(filter.action, `${escapeLike(filter.action)}.%`)
    }
    const rows = this._stmt(`SELECT * FROM audit_log ${whereClause(where)} ORDER BY seq DESC LIMIT ?`)
      .all(...params, limit + 1) as Array<Record<string, unknown>>
    const page = rows.slice(0, limit)
    return {
      entries: page.map(toAudit),
      nextBefore: rows.length > limit ? String(page[page.length - 1]!['seq']) : null,
    }
  }

  // ── Chat history ────────────────────────────────────────────────────────

  /** A member's or a key's conversations in a workspace, newest first (without their messages). */
  listChatThreads(owner: ChatThreadOwner, limit = 200): ChatThreadSummary[] {
    return (this._stmt(`
      SELECT id, workspace_id, owner_kind, owner_id, title, model, peer_id, created_at, updated_at FROM chat_threads
      WHERE owner_kind = ? AND owner_id = ? AND workspace_id = ? ORDER BY updated_at DESC LIMIT ?
    `).all(owner.kind, owner.id, owner.workspaceId, limit) as ChatThreadRow[]).map(chatThreadSummary)
  }

  getChatThread(id: string): ChatThreadRecord | null {
    const row = this._stmt('SELECT * FROM chat_threads WHERE id = ?').get(id) as (ChatThreadRow & { messages: string }) | undefined
    return row ? { ...chatThreadSummary(row), messages: parseJson<unknown[]>(row.messages, []) } : null
  }

  /** Creates or replaces a conversation; the owner and creation time of an existing one never change. */
  saveChatThread(input: { id: string; owner: ChatThreadOwner; title: string; model: string | null; peerId: string | null; messages: unknown[] }): void {
    const now = this._now()
    this._stmt(`
      INSERT INTO chat_threads (id, workspace_id, owner_kind, owner_id, title, model, peer_id, messages, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET title = excluded.title, model = excluded.model, peer_id = excluded.peer_id, messages = excluded.messages, updated_at = excluded.updated_at
    `).run(input.id, input.owner.workspaceId, input.owner.kind, input.owner.id, input.title, input.model, input.peerId, JSON.stringify(input.messages), now, now)
  }

  deleteChatThread(id: string): boolean {
    return this._stmt('DELETE FROM chat_threads WHERE id = ?').run(id).changes > 0
  }

  // ── Favorite models ─────────────────────────────────────────────────────

  /**
   * Model and router ids the owner starred, oldest first. Stars made within
   * the same millisecond keep the order they were made in (rowid), not the
   * ids' alphabetical order.
   */
  listFavoriteModels(owner: FavoriteOwner): string[] {
    return this._stmt('SELECT model FROM favorite_models WHERE owner_kind = ? AND owner_id = ? ORDER BY created_at, rowid')
      .pluck().all(owner.kind, owner.id) as string[]
  }

  /** Stars or unstars a model; false when that changed nothing. */
  setFavoriteModel(owner: FavoriteOwner, model: string, favorite: boolean): boolean {
    const result = favorite
      ? this._stmt('INSERT OR IGNORE INTO favorite_models (owner_kind, owner_id, model, created_at) VALUES (?, ?, ?, ?)').run(owner.kind, owner.id, model, this._now())
      : this._stmt('DELETE FROM favorite_models WHERE owner_kind = ? AND owner_id = ? AND model = ?').run(owner.kind, owner.id, model)
    return result.changes > 0
  }

  countFavoriteModels(owner: FavoriteOwner): number {
    return this._stmt('SELECT COUNT(*) FROM favorite_models WHERE owner_kind = ? AND owner_id = ?').pluck().get(owner.kind, owner.id) as number
  }

  // ── Deposits (confirmations) ────────────────────────────────────────────

  listDeposits(workspaceId: string): DepositRecord[] {
    return (this._stmt('SELECT * FROM deposits WHERE workspace_id = ? ORDER BY block_time DESC').all(workspaceId) as DepositRow[]).map(depositRecord)
  }

  /** A workspace's deposit; one transaction can pay several workspace wallets, so it is keyed by both. */
  getDeposit(workspaceId: string, txHash: string): DepositRecord | null {
    const row = this._stmt('SELECT * FROM deposits WHERE workspace_id = ? AND tx_hash = ?').get(workspaceId, txHash.toLowerCase()) as DepositRow | undefined
    return row ? depositRecord(row) : null
  }

  /** Records a verified deposit once; an existing row (and its approval) is kept as it is. */
  insertDeposit(input: Omit<DepositRecord, 'approval' | 'recordedAt'>): DepositRecord {
    this._stmt(`
      INSERT INTO deposits (tx_hash, workspace_id, wallet, kind, credited_usdc, fee_usdc, block_number, block_time, sources, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, tx_hash) DO NOTHING
    `).run(input.txHash.toLowerCase(), input.workspaceId, input.wallet.toLowerCase(), input.kind, input.creditedUsdc, input.feeUsdc,
      input.blockNumber, input.blockTime, JSON.stringify(input.sources), this._now())
    return this.getDeposit(input.workspaceId, input.txHash)!
  }

  /** Replaces where a deposit's USDC came from, keeping its approval (a sweep whose funding lookup once failed). */
  setDepositSources(workspaceId: string, txHash: string, sources: DepositSource[]): DepositRecord | null {
    this._stmt('UPDATE deposits SET sources = ? WHERE workspace_id = ? AND tx_hash = ?').run(JSON.stringify(sources), workspaceId, txHash.toLowerCase())
    return this.getDeposit(workspaceId, txHash)
  }

  /** Sets (or with null clears) who approved a deposit. */
  /** `approval.at` keeps an approval's original time when it is carried over; a new approval is stamped now. */
  setDepositApproval(workspaceId: string, txHash: string, approval: { byId: string | null; byLabel: string; note: string | null; at?: number } | null): DepositRecord | null {
    if (approval) {
      this._stmt('UPDATE deposits SET approved_by_id = ?, approved_by_label = ?, approved_at = ?, approval_note = ? WHERE workspace_id = ? AND tx_hash = ?')
        .run(approval.byId, approval.byLabel, approval.at ?? this._now(), approval.note, workspaceId, txHash.toLowerCase())
    } else {
      this._stmt('UPDATE deposits SET approved_by_id = NULL, approved_by_label = NULL, approved_at = NULL, approval_note = NULL WHERE workspace_id = ? AND tx_hash = ?')
        .run(workspaceId, txHash.toLowerCase())
    }
    return this.getDeposit(workspaceId, txHash)
  }

  // ── Purchase statements ─────────────────────────────────────────────────

  getBillingProfile(workspaceId: string): BillingProfileRecord | null {
    const row = this._stmt('SELECT * FROM billing_profiles WHERE workspace_id = ?').get(workspaceId) as BillingProfileRow | undefined
    return row ? billingProfileRecord(row) : null
  }

  setBillingProfile(workspaceId: string, profile: Omit<BillingProfileRecord, 'workspaceId' | 'updatedAt'>): BillingProfileRecord {
    this._stmt(`
      INSERT INTO billing_profiles (workspace_id, company_name, address, country, vat_number, registration_number, notes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id) DO UPDATE SET company_name = excluded.company_name, address = excluded.address, country = excluded.country,
        vat_number = excluded.vat_number, registration_number = excluded.registration_number, notes = excluded.notes,
        vat_valid = NULL, vat_checked_at = NULL, updated_at = excluded.updated_at
    `).run(workspaceId, profile.companyName, profile.address, profile.country, profile.vatNumber, profile.registrationNumber,
      profile.notes, this._now())
    return this.getBillingProfile(workspaceId)!
  }

  deleteBillingProfile(workspaceId: string): boolean {
    return this._stmt('DELETE FROM billing_profiles WHERE workspace_id = ?').run(workspaceId).changes > 0
  }

  /**
   * A workspace's paid spend in [from, to), per seller (the router, for a
   * routing fee), model and kind: the model the seller served, or for a
   * routing fee the routing service asked for. Requests are counted once however many
   * charges they carried. A UTC month reads the monthly rollup once it is
   * complete; other bounds read the ledger.
   */
  statementLines(workspaceId: string, from: number, to: number): StatementLineRow[] {
    const rows = (this._readsStatementRollup() && isMonthStart(from) && periodResetsAt('monthly', from) === to
      ? this._stmt(`
        SELECT NULLIF(seller_peer_id, '') AS seller_peer_id, NULLIF(service, '') AS service, routing_fee, SUM(requests) AS requests,
          SUM(input_tokens) AS input_tokens, SUM(cached_input_tokens) AS cached_input_tokens, SUM(output_tokens) AS output_tokens,
          SUM(spent_usdc) AS spent
        FROM statement_monthly
        WHERE workspace_id = ? AND month_start = ?
        GROUP BY seller_peer_id, service, routing_fee
        HAVING SUM(spent_usdc) > 0
      `).all(workspaceId, from)
      : this._stmt(`
        SELECT l.seller_peer_id, ${statementServiceSql('l')} AS service, l.routing_fee, COUNT(DISTINCT COALESCE(l.request_tag, l.external_ref)) AS requests,
          SUM(l.input_tokens) AS input_tokens, SUM(l.cached_input_tokens) AS cached_input_tokens, SUM(l.output_tokens) AS output_tokens,
          -SUM(l.amount_usdc) AS spent
        FROM ledger_entries l
        WHERE ${paidStatementSpendSql('l')} AND l.workspace_id = ? AND l.created_at >= ? AND l.created_at < ?
        GROUP BY l.seller_peer_id, service, l.routing_fee
      `).all(workspaceId, from, to)) as StatementLineSqlRow[]
    return rows.map((row) => ({
      sellerPeerId: row.seller_peer_id,
      model: row.service,
      routingFee: row.routing_fee === 1,
      requests: row.requests,
      inputTokens: row.input_tokens,
      cachedInputTokens: row.cached_input_tokens,
      outputTokens: row.output_tokens,
      spentUsdc: row.spent,
    }))
  }

  /** Workspaces that paid from `buyerIdentity`'s wallet (it can be shared) before `before`, a UTC month start. */
  workspacesSpendingFrom(buyerIdentity: string, before: number): string[] {
    if (this._readsStatementRollup() && isMonthStart(before)) {
      return this._stmt(`SELECT DISTINCT workspace_id FROM statement_monthly
        WHERE buyer_identity = ? AND month_start < ? AND spent_usdc > 0 AND workspace_id <> ''`).pluck().all(buyerIdentity, before) as string[]
    }
    return this._stmt(`SELECT DISTINCT l.workspace_id FROM ledger_entries l
      WHERE ${paidStatementSpendSql('l')} AND l.buyer_identity = ? AND l.created_at < ? AND l.workspace_id IS NOT NULL`)
      .pluck().all(buyerIdentity, before) as string[]
  }

  /** When the workspace first paid for anything; null when it never has. */
  firstSpendAt(workspaceId: string): number | null {
    return this._stmt("SELECT MIN(created_at) FROM ledger_entries WHERE kind = 'spend' AND workspace_id = ? AND amount_usdc < 0").pluck().get(workspaceId) as number | null
  }

  /** Final statements of a workspace, by period ("YYYY-MM"), as issued. */
  listStatements(workspaceId: string): Array<{ period: string; issuedAt: number; content: string }> {
    return (this._stmt('SELECT period, issued_at, content FROM purchase_statements WHERE workspace_id = ? ORDER BY period DESC').all(workspaceId) as Array<{ period: string; issued_at: number; content: string }>)
      .map((row) => ({ period: row.period, issuedAt: row.issued_at, content: row.content }))
  }

  getStatement(workspaceId: string, period: string): { issuedAt: number; content: string } | null {
    const row = this._stmt('SELECT issued_at, content FROM purchase_statements WHERE workspace_id = ? AND period = ?').get(workspaceId, period) as { issued_at: number; content: string } | undefined
    return row ? { issuedAt: row.issued_at, content: row.content } : null
  }

  /** Keeps a final statement as issued; one already kept for the period wins. */
  saveStatement(workspaceId: string, period: string, issuedAt: number, content: string): { issuedAt: number; content: string } {
    this._stmt('INSERT INTO purchase_statements (workspace_id, period, issued_at, content) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, period) DO NOTHING')
      .run(workspaceId, period, issuedAt, content)
    return this.getStatement(workspaceId, period)!
  }

  // ── Alerts ──────────────────────────────────────────────────────────────

  /** A workspace's alert thresholds; every one off until an admin sets it. */
  getAlertSettings(workspaceId: string): AlertSettingsRecord {
    const row = this._stmt('SELECT * FROM alert_settings WHERE workspace_id = ?').get(workspaceId) as AlertSettingsRow | undefined
    return row ? alertSettingsRecord(row) : { workspaceId, ...DEFAULT_ALERT_SETTINGS, updatedAt: null }
  }

  /** Saves the thresholds; without `verifierRepeatMinutes`, the saved one is kept. */
  setAlertSettings(
    workspaceId: string,
    settings: Omit<AlertSettingsRecord, 'workspaceId' | 'updatedAt' | 'verifierRepeatMinutes'> & Partial<Pick<AlertSettingsRecord, 'verifierRepeatMinutes'>>,
  ): AlertSettingsRecord {
    const { verifierRepeatMinutes = this.getAlertSettings(workspaceId).verifierRepeatMinutes } = settings
    this._stmt(`
      INSERT INTO alert_settings (workspace_id, low_balance_usdc, topup_target_usdc, limit_warn_percent, repeat_minutes, verifier_repeat_minutes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id) DO UPDATE SET low_balance_usdc = excluded.low_balance_usdc, topup_target_usdc = excluded.topup_target_usdc,
        limit_warn_percent = excluded.limit_warn_percent, repeat_minutes = excluded.repeat_minutes,
        verifier_repeat_minutes = excluded.verifier_repeat_minutes, updated_at = excluded.updated_at
    `).run(workspaceId, settings.lowBalanceUsdc, settings.topupTargetUsdc, settings.limitWarnPercent, settings.repeatMinutes, verifierRepeatMinutes, this._now())
    return this.getAlertSettings(workspaceId)
  }

  listAlertDestinations(workspaceId?: string): AlertDestinationRecord[] {
    const rows = workspaceId === undefined
      ? this._stmt('SELECT * FROM alert_destinations ORDER BY created_at').all()
      : this._stmt('SELECT * FROM alert_destinations WHERE workspace_id = ? ORDER BY created_at').all(workspaceId)
    return (rows as AlertDestinationRow[]).map(alertDestinationRecord)
  }

  getAlertDestination(id: string): AlertDestinationRecord | null {
    const row = this._stmt('SELECT * FROM alert_destinations WHERE id = ?').get(id) as AlertDestinationRow | undefined
    return row ? alertDestinationRecord(row) : null
  }

  countAlertDestinations(workspaceId: string): number {
    return this._count('SELECT COUNT(*) AS count FROM alert_destinations WHERE workspace_id = ?', workspaceId)
  }

  createAlertDestination(input: Pick<AlertDestinationRecord, 'workspaceId' | 'kind' | 'label' | 'target' | 'secret' | 'events' | 'enabled'>): AlertDestinationRecord {
    const id = newId('ad')
    this._stmt(`
      INSERT INTO alert_destinations (id, workspace_id, kind, label, target, secret, events, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.workspaceId, input.kind, input.label, input.target, input.secret, JSON.stringify(input.events), input.enabled ? 1 : 0, this._now())
    return this.getAlertDestination(id)!
  }

  updateAlertDestination(id: string, patch: Partial<Pick<AlertDestinationRecord, 'label' | 'target' | 'secret' | 'events' | 'enabled'>>): AlertDestinationRecord {
    const current = this.getAlertDestination(id)
    if (!current) throw new Error(`Alert destination ${id} not found`)
    const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) }
    this._stmt('UPDATE alert_destinations SET label = ?, target = ?, secret = ?, events = ?, enabled = ? WHERE id = ?')
      .run(next.label, next.target, next.secret, JSON.stringify(next.events), next.enabled ? 1 : 0, id)
    // The latest delivery may have been the verifier's, which whoever sees the destination from now on may not see.
    if (current.events.includes('verifier') && !next.events.includes('verifier')) {
      this._stmt('UPDATE alert_destinations SET last_sent_at = NULL, last_error = NULL WHERE id = ?').run(id)
    }
    return this.getAlertDestination(id)!
  }

  deleteAlertDestination(id: string): boolean {
    return this._stmt('DELETE FROM alert_destinations WHERE id = ?').run(id).changes > 0
  }

  /** The outcome of the latest delivery to a destination, shown next to it. */
  markAlertDestination(id: string, result: { ok: boolean; error: string | null }): void {
    if (result.ok) this._stmt('UPDATE alert_destinations SET last_sent_at = ?, last_error = NULL WHERE id = ?').run(this._now(), id)
    else this._stmt('UPDATE alert_destinations SET last_error = ? WHERE id = ?').run(result.error, id)
  }

  getAlertIncident(workspaceId: string, incident: string): AlertIncidentRecord | null {
    const row = this._stmt('SELECT * FROM alert_incidents WHERE workspace_id = ? AND incident = ?').get(workspaceId, incident) as AlertIncidentRow | undefined
    return row ? alertIncidentRecord(row) : null
  }

  /** Opens an incident (kept as it is when already open); true when it was not open. */
  openAlertIncident(workspaceId: string, incident: string): boolean {
    return this._stmt('INSERT INTO alert_incidents (workspace_id, incident, opened_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(workspaceId, incident, this._now()).changes > 0
  }

  touchAlertIncident(workspaceId: string, incident: string): void {
    this._stmt('UPDATE alert_incidents SET last_sent_at = ? WHERE workspace_id = ? AND incident = ?').run(this._now(), workspaceId, incident)
  }

  /** Closes an incident; the closed record, or null when it was not open. */
  closeAlertIncident(workspaceId: string, incident: string): AlertIncidentRecord | null {
    const open = this.getAlertIncident(workspaceId, incident)
    if (open) this._stmt('DELETE FROM alert_incidents WHERE workspace_id = ? AND incident = ?').run(workspaceId, incident)
    return open
  }

  listAlertIncidents(workspaceId: string): AlertIncidentRecord[] {
    return (this._stmt('SELECT * FROM alert_incidents WHERE workspace_id = ?').all(workspaceId) as AlertIncidentRow[])
      .map(alertIncidentRecord)
  }

  recordAlertDelivery(input: Omit<AlertDeliveryRecord, 'id' | 'at'>): void {
    this._stmt(`
      INSERT INTO alert_deliveries (workspace_id, destination_id, event_id, event_type, summary, ok, error, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.workspaceId, input.destinationId, input.eventId, input.eventType, input.summary, input.ok ? 1 : 0, input.error, this._now())
    // Only the latest deliveries are kept per workspace; the verifier's never push out those a workspace admin sees.
    const kind = `event_type ${input.eventType.startsWith('verifier.') ? '' : 'NOT '}LIKE 'verifier.%'`
    this._stmt(`
      DELETE FROM alert_deliveries WHERE workspace_id = ? AND ${kind} AND id NOT IN (
        SELECT id FROM alert_deliveries WHERE workspace_id = ? AND ${kind} ORDER BY id DESC LIMIT ?
      )
    `).run(input.workspaceId, input.workspaceId, ALERT_DELIVERIES_KEPT)
  }

  listAlertDeliveries(
    workspaceId: string,
    options: { limit?: number; includeVerifier?: boolean } = {},
  ): AlertDeliveryRecord[] {
    const limit = options.limit ?? 100
    const includeVerifier = options.includeVerifier ?? true
    const sql = includeVerifier
      ? 'SELECT * FROM alert_deliveries WHERE workspace_id = ? ORDER BY id DESC LIMIT ?'
      : "SELECT * FROM alert_deliveries WHERE workspace_id = ? AND event_type NOT LIKE 'verifier.%' ORDER BY id DESC LIMIT ?"
    return (this._stmt(sql).all(workspaceId, limit) as AlertDeliveryRow[]).map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      destinationId: row.destination_id,
      eventId: row.event_id,
      eventType: row.event_type,
      summary: row.summary,
      ok: row.ok === 1,
      error: row.error,
      at: row.at,
    }))
  }

  // ── Settings ────────────────────────────────────────────────────────────

  /**
   * Settings are read on every request, so values are cached for a few
   * seconds. A write through this store clears its cache at once; a write by
   * another process (a CLI command) is seen within `SETTINGS_TTL_MS`.
   */
  getSetting<T>(key: string): T | null {
    const now = Date.now()
    let cached = this._settings.get(key)
    if (!cached || now - cached.at >= SETTINGS_TTL_MS || now < cached.at) {
      const row = this._stmt('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
      cached = { raw: row?.value ?? null, at: now }
      this._settings.set(key, cached)
    }
    // Parsed per call so callers never share (and mutate) one object.
    return cached.raw === null ? null : parseJson<T | null>(cached.raw, null)
  }

  setSetting(key: string, value: unknown): void {
    this._settings.delete(key)
    if (value === null || value === undefined) {
      this._stmt('DELETE FROM settings WHERE key = ?').run(key)
      return
    }
    this._stmt('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value))
  }
}

/** Column names a filter or grouping maps to in each table that carries usage. */
interface ScopeColumns {
  key: string
  workspace: string
  member: string
  model: string
  peer: string
  router: string
  user: string
  time: string
}

const REQUEST_COLUMNS: ScopeColumns = {
  key: 'r.key_id', workspace: 'r.workspace_id', member: 'r.member_id', model: 'r.model', peer: 'r.seller_peer_id', router: 'r.router_peer_id', user: 'r.end_user', time: 'r.started_at',
}
const LEDGER_COLUMNS: ScopeColumns = {
  key: 'l.key_id', workspace: 'l.workspace_id', member: 'l.member_id', model: 'l.model', peer: 'l.seller_peer_id', router: 'l.router_peer_id', user: 'l.end_user', time: 'l.created_at',
}
const ROLLUP_COLUMNS: ScopeColumns = {
  key: 'u.key_id', workspace: 'u.workspace_id', member: 'u.member_id', model: 'u.model', peer: 'u.seller_peer_id', router: 'u.router_peer_id', user: 'u.end_user', time: 'u.hour_start',
}

const HOUR_MS = ROLLUP_HOUR_MS
/** How long the answer to a sold request is kept for a payment, then for the outcome of that, and then to send it again. */
const SOLD_REQUEST_TTL_MS = 24 * HOUR_MS
/**
 * How long an answer counts as unpaid when nobody knows whether its payment settled. By then that has settled or
 * expired (x402 clients sign for five minutes), and a payer who may have paid is not refused other answers.
 */
const PAYMENT_OPEN_MS = 10 * 60 * 1000
/** The backfill aims at chunks of this long, so it never holds the event loop for long. */
const BACKFILL_CHUNK_MS = 50
const BACKFILL_FIRST_CHUNK = 1_000
const BACKFILL_MIN_CHUNK = 100
const BACKFILL_MAX_CHUNK = 5_000
/** Rows `ANALYZE` samples per index of the rollup. */
const ANALYSIS_LIMIT = 1_000
/** Requests `peerStats` reads its medians from, newest first. */
const PEER_STATS_SAMPLE = 20_000
/** `usage_hourly` columns for filters (plain, so its indexes apply; a filter never asks for none)… */
const HOURLY_FILTER_COLUMNS: ScopeColumns = {
  key: 'h.key_id', workspace: 'h.workspace_id', member: 'h.member_id', model: 'h.model', peer: 'h.seller_peer_id', router: 'h.router_peer_id', user: 'h.end_user', time: 'h.hour_start',
}
/**
 * …and for groups, where `''` (none) reads as NULL like the log's own
 * columns. `+h.key_id` keeps SQLite reading a period in time order: grouping
 * through the key index instead looks up every row, at twice the cost.
 */
const HOURLY_GROUP_COLUMNS: ScopeColumns = {
  key: '+h.key_id', workspace: "NULLIF(h.workspace_id, '')", member: "NULLIF(h.member_id, '')", model: "NULLIF(h.model, '')",
  peer: "NULLIF(h.seller_peer_id, '')", router: "NULLIF(h.router_peer_id, '')", user: "NULLIF(h.end_user, '')", time: 'h.hour_start',
}
const HOURLY_TOTALS = USAGE_TOTALS

type UsageRequestRow = { g: string | null; s: string | null; requests: number; failed: number }
type UsageTokenRow = { g: string | null; s: string | null; spent?: number; input_tokens: number; cached_input_tokens: number; output_tokens: number }

/** A partial hour a usage read takes from the log and the ledger: added, or (-1) taken away from the rollup's whole hour. */
type UsageRange = { from: number; to: number; sign: 1 | -1 }

function addKeyUsage(target: KeyUsageStats, add: KeyUsageStats, sign: 1 | -1 = 1): void {
  for (const field of Object.keys(target) as Array<keyof KeyUsageStats>) target[field] += add[field] * sign
}
const TOUCH_INTERVAL_MS = 60 * 1000
const MAX_TRACKED_TOUCHES = 10_000
const SETTINGS_TTL_MS = 5_000
const MAX_CACHED_STATEMENTS = 500
const MAX_ERROR_CODE = 100
const MAX_ERROR_MESSAGE = 500
/** A failed request: finished with an error status. One still in flight is not a failure. */
const FAILED_SQL = '(r.finished_at IS NOT NULL AND (r.status IS NULL OR r.status >= 400))'
/**
 * A call to a model, the kind a key's request count counts. Reads that name
 * no model (listing `/v1/models`, a video's status) stay in the request log
 * but aren't usage: an app polling the model list hasn't sent anything.
 */
const MODEL_REQUEST_SQL = '(r.model IS NOT NULL)'
/**
 * A request whose tokens come only from its response: its spend recorded no
 * token counts (free sellers record none), so the response's own count is used.
 */
const REPORTED_TOKENS_ONLY_SQL = `(r.usage_input_tokens IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM ledger_entries t WHERE t.request_tag = r.tag AND t.kind = 'spend' AND t.input_tokens + t.cached_input_tokens + t.output_tokens > 0
))`

/** WHERE clauses shared by request-log, rollup and ledger queries. */
function scopeSql(filter: UsageFilter, columns: ScopeColumns): { where: string[]; params: unknown[] } {
  const where: string[] = []
  const params: unknown[] = []
  if (filter.keyIds) { where.push(`${columns.key} IN (SELECT value FROM json_each(?))`); params.push(JSON.stringify(filter.keyIds)) }
  if (filter.keyId) { where.push(`${columns.key} = ?`); params.push(filter.keyId) }
  if (filter.workspaceId) { where.push(`${columns.workspace} = ?`); params.push(filter.workspaceId) }
  if (filter.memberId) { where.push(`${columns.member} = ?`); params.push(filter.memberId) }
  if (filter.model) { where.push(`${columns.model} = ?`); params.push(filter.model) }
  if (filter.routerPeerId) { where.push(`${columns.router} = ?`); params.push(filter.routerPeerId.toLowerCase()) }
  if (filter.from != null) { where.push(`${columns.time} >= ?`); params.push(filter.from) }
  if (filter.to != null) { where.push(`${columns.time} < ?`); params.push(filter.to) }
  return { where, params }
}

function whereClause(where: readonly string[]): string {
  return where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
}

/** Escapes LIKE wildcards; the queries declare backslash as the escape character. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/** The SQL a usage report groups by; one group ('all') without a grouping. */
function groupExpression(groupBy: UsageGroupBy | null, columns: ScopeColumns): string {
  if (!groupBy) return "'all'"
  if (groupBy === 'day') return `strftime('%Y-%m-%d', ${columns.time} / 1000, 'unixepoch')`
  if (groupBy === 'hour') return `strftime('%Y-%m-%dT%H', ${columns.time} / 1000, 'unixepoch')`
  return columns[groupBy]
}

/** Groupings whose groups are UTC time buckets (listed oldest first). */
export function isTimeGrouping(groupBy: UsageGroupBy): boolean {
  return groupBy === 'day' || groupBy === 'hour'
}

/** Groups by end user past the largest `MAX_USER_GROUPS` (rows come sorted largest first), folded into one. */
function capUserGroups<Row extends UsageSplitRow>(groupBy: UsageGroupBy, rows: Row[]): Row[] {
  if (groupBy !== 'user' || rows.length <= MAX_USER_GROUPS) return rows
  const rest = rows.slice(MAX_USER_GROUPS)
  const other = { group: OTHER_USERS_GROUP, others: rest.length, ...emptyUsageTotals() }
  for (const row of rest) {
    for (const field of Object.keys(emptyUsageTotals()) as Array<keyof UsageTotalsRow>) other[field] += row[field]
  }
  return [...rows.slice(0, MAX_USER_GROUPS), other as Row]
}

function isEmptyUsage(usage: UsageTotalsRow): boolean {
  return Object.values(usage).every((value) => value === 0)
}

function emptyUsageTotals(): UsageTotalsRow {
  return { requests: 0, failedRequests: 0, spentUsdc: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
}

/** The `spend_totals` / `spend_daily` row key of a budget scope. */
function budgetScopeRow(scope: BudgetScope): { kind: 'key' | 'member' | 'workspace'; id: string } {
  if ('keyId' in scope) return { kind: 'key', id: scope.keyId }
  if ('memberId' in scope) return { kind: 'member', id: scope.memberId }
  return { kind: 'workspace', id: scope.workspaceId }
}

function toKey(row: KeyRow): ApiKeyRecord {
  return {
    id: row.id,
    label: row.label,
    hint: row.key_hint,
    buyerIdentity: row.buyer_identity,
    workspaceId: row.workspace_id ?? DEFAULT_WORKSPACE_ID,
    ownerMemberId: row.owner_member_id,
    source: row.source,
    status: row.status,
    limits: rowLimits(row),
    routingPolicy: parsePolicy(row.routing_policy),
    ownerLimits: rowLimits(row, 'owner_'),
    ownerRoutingPolicy: parsePolicy(row.owner_routing_policy),
    topupEnabled: row.topup_enabled === 1,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  }
}

function toWorkspace(row: WorkspaceRow): WorkspaceRecord {
  return {
    id: row.id,
    name: row.name,
    buyerIdentity: row.buyer_identity,
    isDefault: row.is_default === 1,
    walletAddress: row.wallet_address,
    limits: rowLimits(row),
    routingPolicy: parsePolicy(row.routing_policy),
    orgRoutingPolicy: parsePolicy(row.org_routing_policy),
    createdAt: row.created_at,
  }
}

function toMember(row: MemberRow): MemberRecord {
  return {
    id: row.id,
    label: row.label,
    email: row.email,
    orgRole: row.org_role,
    status: row.status,
    limits: rowLimits(row),
    routingPolicy: parsePolicy(row.routing_policy),
    maxKeys: row.max_keys,
    createdAt: row.created_at,
    joinedAt: row.joined_at,
  }
}

function toInvite(row: InviteRow): InviteRecord {
  return {
    id: row.id,
    memberId: row.member_id,
    label: row.label,
    email: row.email,
    orgRole: row.org_role,
    workspaces: parseJson(row.workspace_roles, []),
    createdBy: row.created_by,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    createdAt: row.created_at,
  }
}

function toPeerList(row: Record<string, unknown>): PeerListRecord {
  return {
    id: row['id'] as string,
    name: row['name'] as string,
    description: row['description'] as string | null,
    peerIds: parseJson(row['peer_ids'] as string, []),
    createdAt: row['created_at'] as number,
  }
}

function toPreset(row: Record<string, unknown>): PresetRecord {
  return {
    id: row['id'] as string,
    slug: row['slug'] as string,
    name: row['name'] as string,
    workspaceId: row['workspace_id'] as string | null,
    model: row['model'] as string,
    routingPolicy: parsePolicy(row['routing_policy'] as string | null),
    systemPrompt: row['system_prompt'] as string | null,
    params: parseJson(row['params'] as string, {}),
    createdAt: row['created_at'] as number,
  }
}

function toAdminToken(row: Record<string, unknown>): AdminTokenRecord {
  return {
    id: row['id'] as string,
    label: row['label'] as string,
    hint: row['hint'] as string,
    scope: row['scope'] as 'admin' | 'read',
    createdBy: row['created_by'] as string | null,
    expiresAt: (row['expires_at'] as number | null) ?? null,
    createdAt: row['created_at'] as number,
    lastUsedAt: row['last_used_at'] as number | null,
    revokedAt: row['revoked_at'] as number | null,
  }
}

function toAudit(row: Record<string, unknown>): AuditRecord {
  const targetKind = row['target_kind'] as string | null
  return {
    id: row['id'] as string,
    at: row['at'] as number,
    actor: { kind: row['actor_kind'] as AuditActorKind, id: row['actor_id'] as string | null, label: row['actor_label'] as string | null },
    action: row['action'] as string,
    target: targetKind ? { kind: targetKind, id: row['target_id'] as string | null, label: row['target_label'] as string | null } : null,
    details: parseJson(row['details'] as string, {}),
    ip: row['ip'] as string | null,
  }
}

/** Where the USDC of a deposit came from: a wallet (or an exchange), or minted straight in by the USDC issuer (card purchases). */
export interface DepositSource {
  from: string
  amountUsdc: number
  txHash: string
}

export type DepositKind = 'transfer' | 'relay' | 'direct'

/** A deposit credited to a workspace wallet, verified against its transaction receipt. */
export interface DepositRecord {
  txHash: string
  workspaceId: string
  wallet: string
  /**
   * transfer: USDC sent to the workspace wallet (from a wallet, an exchange, or minted in for a card purchase);
   * relay: a relayer's sweep of the wallet into the credits (fee taken), internal to the workspace;
   * direct: deposited into the credits by a connected wallet.
   */
  kind: DepositKind
  creditedUsdc: number
  feeUsdc: number
  blockNumber: number
  blockTime: number
  sources: DepositSource[]
  approval: { byId: string | null; byLabel: string; at: number; note: string | null } | null
  recordedAt: number
}

interface DepositRow {
  tx_hash: string
  workspace_id: string
  wallet: string
  kind: DepositKind
  credited_usdc: number
  fee_usdc: number
  block_number: number
  block_time: number
  sources: string
  approved_by_id: string | null
  approved_by_label: string | null
  approved_at: number | null
  approval_note: string | null
  recorded_at: number
}

function depositRecord(row: DepositRow): DepositRecord {
  return {
    txHash: row.tx_hash,
    workspaceId: row.workspace_id,
    wallet: row.wallet,
    kind: row.kind,
    creditedUsdc: row.credited_usdc,
    feeUsdc: row.fee_usdc,
    blockNumber: row.block_number,
    blockTime: row.block_time,
    sources: parseJson<DepositSource[]>(row.sources, []),
    approval: row.approved_at !== null && row.approved_by_label !== null
      ? { byId: row.approved_by_id, byLabel: row.approved_by_label, at: row.approved_at, note: row.approval_note }
      : null,
    recordedAt: row.recorded_at,
  }
}

/** The company a workspace buys for, printed on its purchase statements. */
export interface BillingProfileRecord {
  workspaceId: string
  companyName: string
  /** Street, postal code and city, one per line. */
  address: string
  /** As entered; empty when not given. */
  country: string
  /** The company's tax ID (VAT, GST, EIN…), as entered. */
  vatNumber: string | null
  /** A company register number (e.g. KvK). */
  registrationNumber: string | null
  /** Anything else the buyer wants on its statements (a PO number, cost centre, contact). */
  notes: string | null
  updatedAt: number
}

/** A statement line as both its queries return it (the monthly rollup's and the ledger's). */
interface StatementLineSqlRow {
  seller_peer_id: string | null
  service: string | null
  routing_fee: number
  requests: number
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  spent: number
}

interface BillingProfileRow {
  workspace_id: string
  company_name: string
  address: string
  country: string
  vat_number: string | null
  registration_number: string | null
  notes: string | null
  updated_at: number
}

function billingProfileRecord(row: BillingProfileRow): BillingProfileRecord {
  return {
    workspaceId: row.workspace_id,
    companyName: row.company_name,
    address: row.address,
    country: row.country,
    vatNumber: row.vat_number,
    registrationNumber: row.registration_number,
    notes: row.notes,
    updatedAt: row.updated_at,
  }
}

/** One seller × model × kind of a workspace's paid spend in a period. */
export interface StatementLineRow {
  sellerPeerId: string | null
  model: string | null
  routingFee: boolean
  requests: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  spentUsdc: number
}

function storedRouteSelection(value: unknown): ServedSelection | null {
  if (typeof value !== 'string') return null
  try {
    return parseServedSelection(JSON.parse(value))
  } catch {
    return null
  }
}

/** Deliveries kept per workspace in the alert log. */
export const ALERT_DELIVERIES_KEPT = 500

export type AlertDestinationKind = 'webhook' | 'telegram' | 'email'
/** What a destination subscribes to: the workspace's balance, its spend limits, the gateway's spend tracking, or the verifier on this host. */
export type { AlertEventGroup }

/** A workspace's alert thresholds, in USDC base units; null turns one off. */
export interface AlertSettingsRecord {
  workspaceId: string
  /** `balance.low` once the credits available drop below this. */
  lowBalanceUsdc: number | null
  /** The balance a top-up should bring the credits back to; the alert suggests the difference. */
  topupTargetUsdc: number | null
  /** `limit.near` once a cap is this percent spent. */
  limitWarnPercent: number | null
  /** Repeat an alert that stays open every this many minutes; null sends it once. Not the verifier's. */
  repeatMinutes: number | null
  /** The same for verifier alerts: host-wide, so only organization admins set it, in the default workspace. */
  verifierRepeatMinutes: number | null
  updatedAt: number | null
}

export const DEFAULT_ALERT_SETTINGS: Readonly<Omit<AlertSettingsRecord, 'workspaceId' | 'updatedAt'>> = Object.freeze({
  lowBalanceUsdc: null,
  topupTargetUsdc: null,
  limitWarnPercent: null,
  repeatMinutes: null,
  verifierRepeatMinutes: null,
})

interface AlertSettingsRow {
  workspace_id: string
  low_balance_usdc: number | null
  topup_target_usdc: number | null
  limit_warn_percent: number | null
  repeat_minutes: number | null
  verifier_repeat_minutes: number | null
  updated_at: number
}

function alertSettingsRecord(row: AlertSettingsRow): AlertSettingsRecord {
  return {
    workspaceId: row.workspace_id,
    lowBalanceUsdc: row.low_balance_usdc,
    topupTargetUsdc: row.topup_target_usdc,
    limitWarnPercent: row.limit_warn_percent,
    repeatMinutes: row.repeat_minutes,
    verifierRepeatMinutes: row.verifier_repeat_minutes,
    updatedAt: row.updated_at,
  }
}

/** Where a workspace's alerts go. */
export interface AlertDestinationRecord {
  id: string
  workspaceId: string
  kind: AlertDestinationKind
  label: string
  /** The webhook URL, the Telegram chat id, or the email addresses (comma-separated). */
  target: string
  /** The webhook's signing secret or the Telegram bot token; never sent to the console in full. */
  secret: string | null
  events: AlertEventGroup[]
  enabled: boolean
  createdAt: number
  lastSentAt: number | null
  lastError: string | null
}

interface AlertDestinationRow {
  id: string
  workspace_id: string
  kind: AlertDestinationKind
  label: string
  target: string
  secret: string | null
  events: string
  enabled: number
  created_at: number
  last_sent_at: number | null
  last_error: string | null
}

function alertDestinationRecord(row: AlertDestinationRow): AlertDestinationRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    label: row.label,
    target: row.target,
    secret: row.secret,
    events: parseJson<AlertEventGroup[]>(row.events, []),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    lastSentAt: row.last_sent_at,
    lastError: row.last_error,
  }
}

/** An alert condition that is open: alerted once (and repeated per `repeatMinutes`) until it closes. */
export interface AlertIncidentRecord {
  workspaceId: string
  incident: string
  openedAt: number
  lastSentAt: number | null
}

interface AlertIncidentRow {
  workspace_id: string
  incident: string
  opened_at: number
  last_sent_at: number | null
}

function alertIncidentRecord(row: AlertIncidentRow): AlertIncidentRecord {
  return { workspaceId: row.workspace_id, incident: row.incident, openedAt: row.opened_at, lastSentAt: row.last_sent_at }
}

export interface AlertDeliveryRecord {
  id: number
  workspaceId: string
  destinationId: string
  eventId: string
  eventType: string
  summary: string
  ok: boolean
  error: string | null
  at: number
}

interface AlertDeliveryRow {
  id: number
  workspace_id: string
  destination_id: string
  event_id: string
  event_type: string
  summary: string
  ok: number
  error: string | null
  at: number
}
