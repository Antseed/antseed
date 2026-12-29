import { randomUUID } from 'node:crypto'
import type { AttributedSpendEvent } from '../proxy/spend-attribution.js'
import { BUDGET_PERIODS, cappedPeriods, findLimitBreach, hasSpendLimits, hasZeroLimit, type BudgetLevel, type BudgetLimits, type LimitBreach, type SpendLimits } from './limits.js'
import { parseBaseUnits } from './money.js'
import { isVideoReservationKey, videoReservationKey } from './video-jobs.js'
export { videoJobKey } from './video-jobs.js'
import type { ApiKeyRecord, BudgetScope, GatewayStore, MemberRecord, VideoCommitmentRecord, WorkspaceRecord } from './store.js'

/**
 * The member and workspace a key's request is accounted to, when the caller
 * already loaded them (the gateway does, once per request); otherwise they
 * are read from the store.
 */
export interface KeyContext {
  member: MemberRecord | null
  workspace: WorkspaceRecord | null
}

/** The key's cap per period: the lower of the admins' and the owner's. */
export function effectiveKeyLimits(key: Pick<ApiKeyRecord, 'limits' | 'ownerLimits'>): BudgetLimits {
  const result = {} as BudgetLimits
  for (const period of BUDGET_PERIODS) {
    result[period] = lowerCap(key.limits[period] ?? null, key.ownerLimits?.[period] ?? null)
  }
  return result
}

/** Spend can be signed after the response ends (seller-initiated auth). */
const DEFAULT_SETTLE_GRACE_MS = 60_000

/**
 * An accepted video nobody downloads stops counting against the caps after
 * this long: as long as the buyer keeps the job's route and billing (30 days),
 * so a video that can still be delivered and charged is never forgotten first.
 */
const DEFAULT_VIDEO_COMMITMENT_MS = 30 * 24 * 60 * 60_000

/**
 * A delivered video is charged right after its file is received; if no charge
 * has arrived this long after a complete delivery, none will (the buyer had no
 * billing for the job, or the seller did not bill it), and the job stops
 * holding its price.
 */
const DELIVERY_CHARGE_WAIT_MS = 60 * 60_000

/** What one request holds against its key's caps while in flight, when the buyer's config sets no `payments.maxPerRequestUsdc` ($0.30). */
export const DEFAULT_MAX_PER_REQUEST_USDC = '300000'

/** The buyer's default limit for one video ($5), when its config sets none. */
export const DEFAULT_MAX_VIDEO_REQUEST_USDC = 5_000_000

export interface GatewayAccountingOptions {
  /**
   * Worst-case cost of one request, reserved against the key's caps while it
   * is in flight. The buyer's maxPerRequestUsdc is the natural bound.
   */
  holdUsdc: number
  /**
   * The most one video may cost: the buyer's maxVideoRequestUsdc. A video
   * create reserves up to this much of a key's room while it is priced.
   */
  maxVideoRequestUsdc?: number
  settleGraceMs?: number
  videoCommitmentMs?: number
  now?: () => number
  onLog?: (message: string) => void
}

/**
 * What a key, member or workspace has held against its caps: requests in
 * flight (the per-request maximum each, less what is already signed, until
 * a short grace after they finish), and video (creates still being priced,
 * which hold the room they were told about, plus accepted jobs whose price
 * is not charged yet).
 */
export interface HeldBreakdown {
  requestsUsdc: number
  videoUsdc: number
}

export function heldTotal(held: HeldBreakdown): number {
  return held.requestsUsdc + held.videoUsdc
}

/** What a key's video jobs hold against its caps, as `antseed gateway key show` reads them from the store. */
export interface StoredVideoHolds {
  videoUsdc: number
  videoJobs: number
}

/**
 * What a key's video jobs hold against its caps, read from the store alone (for
 * `antseed gateway key show`, which runs apart from the gateway): the stored
 * commitments and create reservations. Nothing once expired, an hour after a
 * delivery that was never charged, or for a revoked key's job it can no longer
 * retrieve. Request holds live only in the running gateway's memory, so only
 * `GET /v1/key` and a 402 can report them.
 */
export function storedVideoHolds(store: GatewayStore, key: Pick<ApiKeyRecord, 'id' | 'status'>, now: number): StoredVideoHolds {
  let videoUsdc = 0
  let videoJobs = 0
  for (const record of store.keyVideoCommitments(key.id)) {
    if (record.amountUsdc <= 0 || record.expiresAt <= now) continue
    if (record.deliveredAt !== null && now - record.deliveredAt >= DELIVERY_CHARGE_WAIT_MS) continue
    if (key.status === 'revoked' && record.deliveredAt === null && !isVideoReservationKey(record.job)) continue
    videoUsdc += record.amountUsdc
    videoJobs += 1
  }
  return { videoUsdc, videoJobs }
}

/** One level whose caps a key's request is admitted against. */
type BudgetCheck = {
  level: BudgetLevel
  limits: SpendLimits | BudgetLimits
  scope: BudgetScope
  /** With `withoutVideoCreates`, leaving out the room video creates hold while they are priced. */
  held: (withoutVideoCreates?: boolean) => HeldBreakdown
}

type Hold = {
  keyId: string
  memberId: string | null
  workspaceId: string
  buyerIdentity: string
  amountUsdc: number
  finished: boolean
  timer: ReturnType<typeof setTimeout> | null
  /** What the buyer last signed for an answer. */
  signed?: AttributedSpendEvent
  /** A video create whose stored reservation has not been resolved yet (see `admit`). */
  reserved?: boolean
  /** A video create still waiting for its price: it holds the whole room it was told about. */
  videoCreate?: boolean
  /** A committed job's own poll or download, which may still deliver (and so charge) the job. */
  videoJob?: string
}

/** The price of an accepted video job, owed once its file is delivered. Stored, so it survives a restart. */
type VideoCommitment = Omit<VideoCommitmentRecord, 'job'>


export function newRequestTag(): string {
  return `gw_${randomUUID()}`
}

export interface AdmitOptions {
  /** A video create: reserve the room it may spend (up to one video's limit) until its price is known. */
  videoCreate?: boolean
  /** A video job's own poll or download, admitted without that job's commitment. */
  videoJob?: string
  /** The tag of a sold request, whose whole hold must fit: before it is paid for, and again after that, into the room it has held since. */
  saleTag?: string
}

export type Admission =
  /**
   * `remainingUsdc`: the least room left under any cap before this request's
   * hold, or for a video create the allowance reserved for it; null when
   * nothing is capped.
   */
  | { ok: true; tag: string; remainingUsdc: number | null }
  | { ok: false; breach: LimitBreach }
  /**
   * `video_storage`: a capped video create whose reservation could not be
   * stored; it is not started. `video_pricing`: the request only fails
   * because video creates still being priced hold the room they may spend;
   * it fits once they are priced (seconds), so it may be retried.
   */
  | { ok: false; breach: null; reason: 'video_storage' | 'video_pricing' }

/**
 * Hold → settle accounting per key. Admission reserves a hold so concurrent
 * requests cannot all slip under a cap; signed spend reported by the buyer
 * settles into the ledger, and the hold is released once the request is done.
 * Prepaid balances and payments per key reuse the same ledger.
 */
export class GatewayAccounting {
  private readonly _holds = new Map<string, Hold>()
  /** Accepted video jobs, by `videoJobKey`: their price counts against the caps until delivered, failed or expired. */
  private readonly _videoCommitments = new Map<string, VideoCommitment>()
  /**
   * Commitment writes that failed, retried before admitting a capped request
   * (null: a delete). A job's write also removes its create's reservation
   * (`replaces`), in the same transaction.
   */
  private readonly _pendingVideoWrites = new Map<string, { record: VideoCommitmentRecord | null; replaces?: string }>()
  /** Whether the stored commitments were read; until then a capped request cannot be admitted safely. */
  private _videoCommitmentsLoaded = false
  private readonly _settleGraceMs: number
  private readonly _videoCommitmentMs: number
  private readonly _maxVideoRequestUsdc: number
  private readonly _now: () => number

  constructor(private readonly _store: GatewayStore, private readonly _options: GatewayAccountingOptions) {
    this._settleGraceMs = _options.settleGraceMs ?? DEFAULT_SETTLE_GRACE_MS
    this._videoCommitmentMs = _options.videoCommitmentMs ?? DEFAULT_VIDEO_COMMITMENT_MS
    this._maxVideoRequestUsdc = _options.maxVideoRequestUsdc ?? DEFAULT_MAX_VIDEO_REQUEST_USDC
    this._now = _options.now ?? (() => Date.now())
    this._loadVideoCommitments()
  }

  /** What each request holds, as the config said when the gateway started. */
  get holdUsdc(): number {
    return this._options.holdUsdc
  }

  /** In-flight holds plus accepted videos not yet charged, optionally leaving one video job out. */
  heldUsdc(keyId: string, excludeVideoJob?: string, withoutVideoCreates = false): number {
    return heldTotal(this.heldBreakdown(keyId, excludeVideoJob, withoutVideoCreates))
  }

  /** `heldUsdc`, split into requests in flight and video. */
  heldBreakdown(keyId: string, excludeVideoJob?: string, withoutVideoCreates = false): HeldBreakdown {
    return this._held((hold) => hold.keyId === keyId, excludeVideoJob, withoutVideoCreates)
  }

  /** Holds in flight for every key a member owns. */
  heldForMember(memberId: string, excludeVideoJob?: string, withoutVideoCreates = false): number {
    return heldTotal(this._held((hold) => hold.memberId === memberId, excludeVideoJob, withoutVideoCreates))
  }

  heldForWorkspace(workspaceId: string, excludeVideoJob?: string, withoutVideoCreates = false): number {
    return heldTotal(this._held((hold) => hold.workspaceId === workspaceId, excludeVideoJob, withoutVideoCreates))
  }

  /**
   * How many requests a wallet may still have to pay for: those in flight, and those that ended in the last minute.
   * With `seller`, without those that ended and whose answer from this seller the buyer had signed for before `since`.
   */
  openRequests(buyerIdentity: string, seller?: { peerId: string; since: number }): number {
    let count = 0
    for (const hold of this._holds.values()) {
      if (hold.buyerIdentity !== buyerIdentity) continue
      if (seller && hold.finished && hold.signed?.sellerPeerId === seller.peerId && hold.signed.at < seller.since) continue
      count += 1
    }
    return count
  }

  private _held(match: (hold: Omit<Hold, 'buyerIdentity' | 'finished' | 'timer'>) => boolean, excludeVideoJob?: string, withoutVideoCreates = false): HeldBreakdown {
    const held: HeldBreakdown = { requestsUsdc: 0, videoUsdc: 0 }
    for (const hold of this._holds.values()) {
      if (!match(hold) || (withoutVideoCreates && hold.videoCreate)) continue
      if (hold.videoCreate || hold.videoJob) held.videoUsdc += hold.amountUsdc
      else held.requestsUsdc += hold.amountUsdc
    }
    const now = this._now()
    // A revoked key cannot retrieve its jobs any more (only the creating key may), so they are never charged:
    // unless a retrieve admitted before the revocation is still running, or a delivery's charge is still to come.
    let retrieving: Set<string> | null = null
    const chargeable = (job: string, commitment: VideoCommitment): boolean => {
      if (commitment.deliveredAt !== null) return true
      retrieving ??= new Set([...this._holds.values()].flatMap((hold) => hold.videoJob ? [hold.videoJob] : []))
      return retrieving.has(job)
    }
    const active = new Map<string, boolean>()
    const isActive = (keyId: string): boolean => {
      let result = active.get(keyId)
      if (result === undefined) {
        try {
          result = this._store.getKey(keyId)?.status !== 'revoked'
        } catch {
          // Unreadable: keep counting it, the safe side.
          result = true
        }
        active.set(keyId, result)
      }
      return result
    }
    for (const [job, commitment] of this._videoCommitments) {
      if (commitment.expiresAt <= now) {
        this._forgetVideo(job)
        continue
      }
      if (commitment.amountUsdc > 0 && commitment.deliveredAt !== null && now - commitment.deliveredAt >= DELIVERY_CHARGE_WAIT_MS) {
        this._setVideoHeld(job, commitment, 0)
      }
      if (commitment.amountUsdc > 0 && job !== excludeVideoJob && match(commitment) && (isActive(commitment.keyId) || chargeable(job, commitment))) held.videoUsdc += commitment.amountUsdc
    }
    return held
  }

  /**
   * A video create was accepted: remember which key owns the job (only that
   * key may retrieve it) and keep `amountUsdc` counted against the caps of the
   * key, member and workspace the create was admitted for until the buyer's
   * charge for its delivery arrives, the buyer retires the job, or the record
   * expires. A key without caps records the price too, so caps added later
   * count the job.
   *
   * Part of the price may already be spent by the create itself (a one-off
   * channel's opening fee counts toward the video): what is already in the
   * ledger is not held again, and a charge on the create that arrives later
   * lowers the commitment like any other charge of the job (see `ingest`).
   */
  commitVideo(tag: string, job: string, amountUsdc: number): void {
    const hold = this._holds.get(tag)
    if (!hold) return
    const existing = this._videoCommitments.get(job)
    if (existing && existing.keyId !== hold.keyId && existing.expiresAt > this._now()) {
      // Another key's job by the same ID: it keeps its owner and commitment. This create's job cannot be
      // retrieved by its key (only the owner may), so it is never charged to it.
      this._options.onLog?.('gateway ignored a video job ID that another key already owns')
      this.videoNotAccepted(tag)
      return
    }
    let spent = 0
    try {
      spent = this._store.spendForRequest(tag)
    } catch {
      // Unreadable now: hold the whole price, never less than the job can still be charged.
    }
    const commitment: VideoCommitment = {
      keyId: hold.keyId,
      memberId: hold.memberId,
      workspaceId: hold.workspaceId,
      amountUsdc: Math.max(0, Math.floor(amountUsdc) - spent),
      expiresAt: this._now() + this._videoCommitmentMs,
      deliveredAt: null,
    }
    this._videoCommitments.set(job, commitment)
    this._storeVideo(job, { job, ...commitment }, hold.reserved ? videoReservationKey(tag) : undefined)
    hold.reserved = false
    hold.videoCreate = false
  }

  /** A video create ended without an accepted job: its reservation goes. */
  videoNotAccepted(tag: string): void {
    const hold = this._holds.get(tag)
    if (!hold?.reserved) return
    hold.reserved = false
    hold.videoCreate = false
    this._storeVideo(videoReservationKey(tag), null)
  }

  /** Abandon an admission before forwarding: clears any video reservation before releasing the hold. */
  cancelAdmission(tag: string): void {
    this.videoNotAccepted(tag)
    this.release(tag)
  }

  /** The key that created a video job through this gateway, if it is still remembered. */
  videoJobOwner(job: string): string | null {
    const commitment = this._videoCommitments.get(job)
    return commitment && commitment.expiresAt > this._now() ? commitment.keyId : null
  }

  /** Whether `job` is an active commitment owned by `keyId` (already covered, so polls/retrieves bypass current caps). */
  hasCommittedVideo(keyId: string, job: string): boolean {
    return this.videoJobOwner(job) === keyId
  }

  /** What a video job still holds against the caps (0 once charged, or for an uncapped key). */
  videoJobHeldUsdc(job: string): number {
    return this._videoCommitments.get(job)?.amountUsdc ?? 0
  }

  /**
   * The buyer retired the job: it failed, its seller no longer has it, or the
   * buyer has no record of it. It can never be delivered or charged.
   */
  dropVideo(job: string): void {
    if (this._videoCommitments.has(job)) this._forgetVideo(job)
  }

  /** A retrieve streamed the job's whole file: its charge should follow (see DELIVERY_CHARGE_WAIT_MS). */
  videoDelivered(job: string): void {
    const commitment = this._videoCommitments.get(job)
    if (!commitment || commitment.deliveredAt !== null) return
    commitment.deliveredAt = this._now()
    this._storeVideo(job, { job, ...commitment })
  }

  /**
   * The buyer charged `amountUsdc` for the job's delivery: that much is in the
   * ledger now, so the job holds that much less. Spend plus what the job still
   * holds stays the same, whatever request the charge names. Ownership stays,
   * so its owner can download it again (the buyer does not charge twice).
   */
  private _videoCharged(job: string, amountUsdc: number): void {
    const commitment = this._videoCommitments.get(job)
    if (!commitment || commitment.amountUsdc === 0) return
    this._setVideoHeld(job, commitment, Math.max(0, commitment.amountUsdc - amountUsdc))
  }

  private _setVideoHeld(job: string, commitment: VideoCommitment, amountUsdc: number): void {
    commitment.amountUsdc = amountUsdc
    this._storeVideo(job, { job, ...commitment })
  }

  private _forgetVideo(job: string): void {
    this._videoCommitments.delete(job)
    this._storeVideo(job, null)
  }

  /**
   * Commitments live in memory first and are stored so a restart keeps them.
   * A failed write (for example another process holding the database lock)
   * does not fail the request that caused it; it is retried, and until it
   * succeeds capped requests are refused (see `videoCommitmentsReady`).
   * A restart before the retry still keeps the job counted: its create's
   * reservation, stored before the create was sent, is only removed in the
   * same transaction that stores the job (see `_loadVideoCommitments`).
   */
  private _storeVideo(job: string, record: VideoCommitmentRecord | null, replaces?: string): void {
    this._pendingVideoWrites.delete(job)
    try {
      if (record) this._store.saveVideoCommitment(record, replaces)
      else this._store.deleteVideoCommitment(job)
    } catch (error) {
      this._pendingVideoWrites.set(job, { record, ...(replaces !== undefined ? { replaces } : {}) })
      this._options.onLog?.(`gateway could not store a video commitment: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Reads the stored commitments. A create's reservation still stored was
   * left by a gateway that stopped before storing the create's job: when the
   * request log names the job, the reservation becomes that job's commitment
   * (the buyer's price as logged with the job, or the whole room the create
   * was told about when no price was logged, less what it already spent),
   * since its key can still retrieve it and be charged; otherwise the create
   * was not accepted, or its job cannot be retrieved through this gateway
   * (no record names its owner), so it is never charged and the reservation
   * goes.
   */
  private _loadVideoCommitments(): void {
    try {
      const rows = this._store.listVideoCommitments(this._now())
      const stored = new Set(rows.map((row) => row.job))
      for (const { job, ...commitment } of rows) {
        if (!isVideoReservationKey(job)) {
          if (!this._videoCommitments.has(job) && !this._pendingVideoWrites.has(job)) this._videoCommitments.set(job, commitment)
          continue
        }
        const tag = job.slice(videoReservationKey('').length)
        const created = this._store.videoCreateJob(tag)
        if (!created || stored.has(created) || this._videoCommitments.has(created)) {
          this._store.deleteVideoCommitment(job)
          continue
        }
        // Everything already charged for the job (its create, polls and delivery) is spend, not held again; a
        // delivered job gets the same hour for its charge as any other.
        const jobId = created.slice(created.indexOf('\n') + 1)
        const delivery = this._store.videoJobDeliveredAt(commitment.keyId, jobId)
        // The buyer refuses a video priced above the room it was told about, so the logged price is never more.
        const price = this._store.videoCreatePrice(tag)
        const owed = price === null ? commitment.amountUsdc : Math.min(commitment.amountUsdc, price)
        const recovered = {
          ...commitment,
          amountUsdc: Math.max(0, owed - this._store.videoJobSpend(commitment.keyId, jobId)),
          deliveredAt: delivery,
        }
        this._store.saveVideoCommitment({ job: created, ...recovered }, job)
        stored.add(created)
        this._videoCommitments.set(created, recovered)
      }
      this._videoCommitmentsLoaded = true
    } catch (error) {
      this._options.onLog?.(`gateway could not load video commitments: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Whether every video commitment is read and stored, so caps can be applied:
   * retries a failed load and failed writes first. A delete that still fails
   * only over-counts after a restart (the safe side) and does not block.
   */
  videoCommitmentsReady(): boolean {
    if (!this._videoCommitmentsLoaded) this._loadVideoCommitments()
    for (const [job, { record, replaces }] of [...this._pendingVideoWrites]) this._storeVideo(job, record, replaces)
    return this._videoCommitmentsLoaded && [...this._pendingVideoWrites.values()].every(({ record }) => record === null)
  }


  /** Whether any level above or at the key caps spend (so admission depends on the spend feed). */
  hasBudgets(key: ApiKeyRecord, context: KeyContext = this._context(key)): boolean {
    return this._budgetChecks(key, context).some(({ limits }) => hasSpendLimits(limits))
  }

  /** Whether the key (either of its layers), its member or its workspace has a cap of $0: it can never pay a seller. */
  hasZeroBudget(key: ApiKeyRecord, context: KeyContext = this._context(key)): boolean {
    return this._budgetChecks(key, context).some(({ limits }) => hasZeroLimit(limits))
  }

  /** The key (the lower of its admin and owner caps), the member who owns it and its workspace. */
  private _budgetChecks(key: ApiKeyRecord, { member, workspace }: KeyContext, excludeVideoJob?: string): BudgetCheck[] {
    const checks: BudgetCheck[] = [
      { level: 'key', limits: effectiveKeyLimits(key), scope: { keyId: key.id }, held: (without) => this.heldBreakdown(key.id, excludeVideoJob, without) },
    ]
    if (member) checks.push({ level: 'member', limits: member.limits, scope: { memberId: member.id }, held: (without) => this._held((hold) => hold.memberId === member.id, excludeVideoJob, without) })
    if (workspace) checks.push({ level: 'workspace', limits: workspace.limits, scope: { workspaceId: workspace.id }, held: (without) => this._held((hold) => hold.workspaceId === workspace.id, excludeVideoJob, without) })
    return checks
  }

  private _context(key: ApiKeyRecord): KeyContext {
    return {
      member: key.ownerMemberId ? this._store.getMember(key.ownerMemberId) : null,
      workspace: this._store.getWorkspace(key.workspaceId),
    }
  }

  /**
   * Admits a paid request only when the key (the lower of its admin and
   * owner caps), the member who owns it and its workspace all have room.
   * Member and workspace spend is the ledger as attributed at request time,
   * so a member who revokes a key and creates a new one still counts
   * everything spent before against the member's caps. Levels and periods
   * without a cap cost no query. A video job's own polls and delivery are
   * admitted without its own commitment (`videoJob`), which they would
   * otherwise count twice.
   */
  admit(key: ApiKeyRecord, context: KeyContext = this._context(key), { videoCreate = false, videoJob, saleTag }: AdmitOptions = {}): Admission {
    const now = this._now()
    const needsUsdc = saleTag ? this._options.holdUsdc : 0
    if (saleTag) this.release(saleTag)
    // A job that still holds its price already covers its delivery's charge, and one that holds nothing (free,
    // or already charged: the buyer charges a job once) has none to come: its own polls and download are
    // admitted even when other spend has filled the caps since, so the job can always finish (or be retired).
    const own = videoJob ? this._videoCommitments.get(videoJob) : undefined
    if (own && own.keyId === key.id && own.expiresAt > now) {
      const tag = newRequestTag()
      this._holds.set(tag, { keyId: key.id, memberId: key.ownerMemberId, workspaceId: key.workspaceId, buyerIdentity: key.buyerIdentity, amountUsdc: 0, finished: false, timer: null, videoJob })
      return { ok: true, tag, remainingUsdc: null }
    }
    let remainingUsdc: number | null = null
    for (const { level, limits, scope, held } of this._budgetChecks(key, context, videoJob)) {
      const periods = cappedPeriods(limits)
      if (periods.length === 0) continue
      const spent = this._store.spendByPeriod(scope, now, periods)
      const parts = held()
      const heldUsdc = heldTotal(parts)
      const breach = findLimitBreach(limits, spent, heldUsdc, now, needsUsdc)
      if (breach) {
        // Room a create holds while it is priced comes back in seconds: say so, rather than that the cap is reached.
        if (findLimitBreach(limits, spent, heldTotal(held(true)), now, needsUsdc) === null) return { ok: false, breach: null, reason: 'video_pricing' }
        return { ok: false, breach: { ...breach, level, heldRequestsUsdc: parts.requestsUsdc, heldVideoUsdc: parts.videoUsdc } }
      }
      for (const period of periods) {
        const room = (limits[period] ?? 0) - (spent[period] ?? 0) - heldUsdc
        remainingUsdc = remainingUsdc === null ? room : Math.min(remainingUsdc, room)
      }
    }
    // A video create may start a job worth up to the room it is told about, so it
    // holds all of that until the buyer reports the price: two creates in flight
    // at once cannot both be told the same room.
    if (videoCreate && remainingUsdc !== null) remainingUsdc = Math.min(remainingUsdc, this._maxVideoRequestUsdc)
    const tag = saleTag ?? newRequestTag()
    const hold: Hold = {
      keyId: key.id,
      memberId: key.ownerMemberId,
      workspaceId: key.workspaceId,
      buyerIdentity: key.buyerIdentity,
      amountUsdc: videoCreate && remainingUsdc !== null ? remainingUsdc : this._options.holdUsdc,
      finished: false,
      timer: null,
    }
    if (videoCreate && remainingUsdc !== null) {
      // Stored before the create is sent, so a job the buyer accepts is never lost from the caps, even when
      // its own commitment cannot be stored and the gateway restarts (see `_loadVideoCommitments`).
      try {
        this._store.saveVideoCommitment({
          job: videoReservationKey(tag), keyId: hold.keyId, memberId: hold.memberId, workspaceId: hold.workspaceId,
          amountUsdc: remainingUsdc, expiresAt: now + this._videoCommitmentMs, deliveredAt: null,
        })
      } catch (error) {
        this._options.onLog?.(`gateway could not store a video reservation: ${error instanceof Error ? error.message : String(error)}`)
        return { ok: false, breach: null, reason: 'video_storage' }
      }
      hold.reserved = true
      hold.videoCreate = true
    }
    this._holds.set(tag, hold)
    return { ok: true, tag, remainingUsdc }
  }

  /** Drops a hold at once, for a request that never reached the buyer. */
  release(tag: string): void {
    const hold = this._holds.get(tag)
    if (hold?.timer) clearTimeout(hold.timer)
    this._holds.delete(tag)
  }

  /** The response is over; keep the hold briefly for spend that is signed late. */
  finish(tag: string): void {
    const hold = this._holds.get(tag)
    if (!hold || hold.finished) return
    hold.finished = true
    hold.timer = setTimeout(() => this._holds.delete(tag), this._settleGraceMs)
    hold.timer.unref?.()
  }

  /** Holds room for the last requests of a key before a restart: their cost, and the credits that they took, may not show yet. */
  resumeHolds(keyId: string): void {
    for (const { tag, ...request } of this._store.requestsEndedSince(keyId, this._now() - this._settleGraceMs)) {
      this._holds.set(tag, { ...request, amountUsdc: this._options.holdUsdc, finished: false, timer: null })
      this.finish(tag)
    }
  }

  /**
   * Settle spend events reported by the buyer. Unknown tags belong to other
   * clients; an event signed by a different identity than the key's is ignored.
   */
  ingest(bootId: string, events: readonly AttributedSpendEvent[]): number {
    let recorded = 0
    for (const event of events) {
      const request = this._store.findRequest(event.tag)
      if (!request || request.buyerIdentity !== event.buyerIdentity) continue
      const inserted = this._store.recordLedgerEntry({
        kind: 'spend',
        keyId: request.keyId,
        buyerIdentity: request.buyerIdentity,
        amountUsdc: parseBaseUnits(event.amountUsdc),
        externalRef: `spend:${bootId}:${event.seq}`,
        requestTag: event.tag,
        sellerPeerId: event.sellerPeerId,
        inputTokens: parseBaseUnits(event.inputTokens),
        cachedInputTokens: parseBaseUnits(event.cachedInputTokens),
        outputTokens: parseBaseUnits(event.outputTokens),
        createdAt: event.at,
        // Spend counts against whoever the request was admitted for.
        workspaceId: request.workspaceId,
        memberId: request.memberId,
        model: request.model,
        endUser: request.endUser,
        routingFee: event.purpose === 'routing',
      })
      if (!inserted) continue
      recorded += 1
      // A charge of a video job (its create's opening fee, a poll or its delivery): that much of its commitment is now spend.
      // Spend without a request ID is only attributed to the seller's latest request, so it may not be the job's.
      if (request.videoJob && event.requestId !== null) this._videoCharged(request.videoJob, parseBaseUnits(event.amountUsdc))
      // Settled spend replaces that much of the request's worst-case hold.
      // The rest stays until the grace period ends: one request can sign
      // several deltas, and later ones still need to be covered.
      const hold = this._holds.get(event.tag)
      if (!hold) continue
      hold.amountUsdc = Math.max(0, hold.amountUsdc - parseBaseUnits(event.amountUsdc))
      // Only what is signed for an answer names its request and counts tokens; more room for the seller counts none.
      const tokens = parseBaseUnits(event.inputTokens) + parseBaseUnits(event.outputTokens)
      if (event.requestId !== null && event.purpose !== 'routing' && tokens > 0) hold.signed = event
    }
    return recorded
  }

  dispose(): void {
    for (const hold of this._holds.values()) if (hold.timer) clearTimeout(hold.timer)
    this._holds.clear()
    // Commitments stay stored: the next gateway reloads them.
    this._videoCommitments.clear()
  }
}

/** The stricter of two caps; null is no cap. */
function lowerCap(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.min(a, b)
}
