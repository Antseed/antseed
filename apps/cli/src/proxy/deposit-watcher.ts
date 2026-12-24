/**
 * Watches the buyer's hot wallet for incoming USDC and sweeps it into the
 * deposits contract via a relayer — the daemon-side engine behind the
 * desktop's automatic deposits and `antseed deposit`.
 *
 * The buyer never holds funds and never pays gas: the sweep is authorized
 * off-chain (EIP-3009 receive authorization) and broadcast by whichever peer
 * relays it — this module signs and waits, it never sends a transaction.
 *
 * All I/O is injected so the same engine runs inside the buyer daemon
 * (dispatch through the live node) and inside one-shot CLI commands
 * (dispatch through an ephemeral node).
 */
import { buildReceiveAuthorization, decodeSweepFunding, makeUsdcDomain, RELAY_MIN_REMAINING_VALIDITY_SECS } from '@antseed/node'
import type { ExpectedFundingTransfer, FundingTransferProof, Identity, SweepFundingPayload, SweepReceiptPayload, SweepRequestPayload } from '@antseed/node'
import { log } from './request-utils.js'

export type DepositWatchPhase = 'deferred' | 'received' | 'sweeping' | 'credited' | 'error'

/**
 * Why a sweep is waiting instead of running.
 * below-minimum — the wallet can't cover the relay fee plus the contract's
 *   deposit floor (applied to every sweep, not only the first). More USDC
 *   must arrive before anything moves.
 * credit-limit — the deposits balance is at (or near) the buyer's credit
 *   limit; the wallet tops up automatically once spending frees half of it.
 */
export type DepositDeferReason = 'below-minimum' | 'credit-limit'

export interface DepositWatchEvent {
  /** Monotonic per-watcher counter so pollers can forward each event exactly once. */
  seq: number
  phase: DepositWatchPhase
  amountBaseUnits?: string
  txHash?: string
  error?: string
  /** Set on 'deferred' events. */
  reason?: DepositDeferReason
  /** below-minimum only: the wallet balance a sweep needs (fee included). */
  minRequiredBaseUnits?: string
  at: number
}

/**
 * active — a deposit flow is on screen (desktop view, gateway console or
 *   `antseed deposit`). The gateway console re-requests it as a heartbeat and
 *   without one for `DEPOSIT_WATCH_ACTIVE_TTL_MS` it falls back to background
 *   on its own; other callers keep it until they demote it.
 * background — the flow closed; card/Fun deliveries can land minutes later,
 *   so keep a slow poll until the linger window passes with an empty wallet.
 * idle — the daemon's resting cadence (auto-sweep on): watch forever, cheaply.
 * off — not polling.
 */
export type DepositWatchMode = 'active' | 'background' | 'idle' | 'off'

export interface DepositWatcherStatus {
  mode: DepositWatchMode
  address: string
  /** Last observed hot-wallet USDC balance in base units. */
  usdcBalance: string
  sweepInFlight: boolean
  lastEvent: DepositWatchEvent | null
}

/** The read surface the watcher needs; DepositsClient satisfies it. */
export interface DepositWatcherDepositsReader {
  getUSDCBalance(address: string): Promise<bigint>
  getBuyerBalance(address: string): Promise<{ available: bigint; reserved: bigint }>
  getBuyerCreditLimit(address: string): Promise<bigint>
  /** The contract's first-deposit floor; the constant fallback covers readers without it. */
  getMinBuyerDeposit?(): Promise<bigint>
}

/** The relay surface the watcher needs; DepositRelayClient satisfies it. */
export interface DepositWatcherRelayReader {
  fee(): Promise<bigint>
  verifyUsdcDomain(usdcAddress: string, domain: ReturnType<typeof makeUsdcDomain>): Promise<boolean>
  getSweepConfirmation(
    txHash: string,
    expected: { buyer: string; deposited: bigint; fee: bigint; authNonce: string },
  ): Promise<{ deposited: bigint; txHash: string } | null>
  isAuthorizationUsed(usdcAddress: string, authorizer: string, nonce: string): Promise<boolean>
  /** The transaction that used a payer's authorization, and whether it paid this wallet; null when none is found (yet). */
  findFundingTransfer(usdcAddress: string, expected: ExpectedFundingTransfer, txHashHint?: string): Promise<FundingTransferProof | null>
}

export interface DepositWatcherDeps {
  wallet: Identity['wallet']
  address: string
  depositsClient: DepositWatcherDepositsReader
  relayClient: DepositWatcherRelayReader
  usdcAddress: string
  evmChainId: number
  depositRelayAddress: string
  /** Offer the signed payload to relayers (one at a time, via a node); `submitted`: a relayer started sending it. */
  dispatch: (payload: SweepRequestPayload) => Promise<SweepDispatch>
  /** Refresh discovery and connect to a few relay-capable peers (`funded`: ones that relay funded sweeps). */
  connectRelayers: (options?: { funded?: boolean }) => Promise<void>
  /** Latest relayer receipt for a sweep authNonce, if one arrived. */
  getReceipt: (authNonce: string) => Promise<SweepReceiptPayload | null>
  onEvent?: (event: DepositWatchEvent) => void
  /** Resting cadence once the background linger expires; null stops instead. */
  idleIntervalMs?: number | null
  /**
   * Shared poll loop for many watchers (the buyer daemon's wallets): one
   * batched balance read per tick instead of a timer and a read per wallet.
   * Without it the watcher polls on its own timer (one-shot commands).
   */
  scheduler?: DepositWatchScheduler
  /** What a new session reserves (the buyer's `maxReserveAmountUsdc`); defaults to $1. */
  sessionReserveBaseUnits?: bigint
  /** How long a funded top-up waits for its transfer to land once a relayer started it (tests shorten it). */
  fundingConfirmTimeoutMs?: number
}

/** How an offer to relayers went (`AntseedNode.dispatchSweepRequest`). */
export interface SweepDispatch {
  offered: number
  accepted: boolean
  /** Whether any relayer started sending it. */
  submitted?: boolean
  /** Every relayer it was offered to refused it before sending anything: none of it can reach the chain. */
  declined?: boolean
}

/** What a shared poll loop needs from a watcher; `DepositWatchHub` implements the other side. */
export interface DepositWatchScheduler {
  /** Poll the watcher every `intervalMs` (replacing an earlier registration); null unregisters. */
  schedule(watcher: DepositWatcher, intervalMs: number | null, options?: { pollNow?: boolean }): void
}

export const DEPOSIT_WATCH_ACTIVE_INTERVAL_MS = 2_000
export const DEPOSIT_WATCH_BACKGROUND_INTERVAL_MS = 15_000
export const DEPOSIT_WATCH_IDLE_INTERVAL_MS = 30_000
/** A gateway console's active watch lapses to background unless promoted again within this window. */
export const DEPOSIT_WATCH_ACTIVE_TTL_MS = 5 * 60_000
// How long the background watch keeps polling an empty wallet before falling
// back to idle (or stopping). Any activity re-arms it.
const DEPOSIT_WATCH_LINGER_MS = 30 * 60_000
const SWEEP_AUTH_VALIDITY_SECS = 3_600
const SWEEP_CONFIRM_TIMEOUT_MS = 120_000
const SWEEP_POLL_INTERVAL_MS = 1_000
// After a failed/incomplete sweep the funds stay in the wallet; retry on the
// watcher tick once this cooldown passes instead of hammering the network.
const SWEEP_RETRY_COOLDOWN_MS = 60_000
// A funded top-up waits this long for a sweep already in flight to finish.
const FUNDED_SWEEP_QUEUE_MS = 30_000
// Offering a funded top-up to relayers, and connecting to more of them, can take this long.
const FUNDED_DISPATCH_ALLOWANCE_SECS = 30
/**
 * The least validity a funded top-up's payment must have left when it arrives: what a relayer
 * requires when it gets it, after a wait for a sweep in flight and the offer to relayers.
 */
export const FUNDED_TOPUP_MIN_VALIDITY_SECS =
  RELAY_MIN_REMAINING_VALIDITY_SECS + FUNDED_SWEEP_QUEUE_MS / 1_000 + FUNDED_DISPATCH_ALLOWANCE_SECS
// How long a funded top-up waits for its transfer to land once a relayer took it.
const FUNDING_CONFIRM_TIMEOUT_MS = 60_000
// AntseedDeposits enforces a minimum first deposit (net of the fee). Read
// from the contract; this is the fallback when the read fails.
const MIN_FIRST_DEPOSIT_BASE_UNITS = 1_000_000n
// Minimum top-up when the sweep is clamped by the credit-limit headroom:
// at least this much, and at least TOPUP_LIMIT_DIVISOR-th of the credit
// limit. Without it, a wallet holding more than the remaining headroom
// grinds into the limit gap in small increments — a sweep (and its fixed
// relay fee, and a deposit row) every time spending frees a dollar or two.
const MIN_TOPUP_BASE_UNITS = 1_000_000n
const TOPUP_LIMIT_DIVISOR = 2n
// The half-limit share applies only while the spendable credits still cover
// a new session's reservation (the buyer's maxReserveAmountUsdc). Below that,
// nothing new can be paid for until a refill lands, so the top-up goes as
// soon as the $1 minimum fits.
const SESSION_RESERVE_BASE_UNITS = 1_000_000n

/** A relayer's progress report on a sweep, with the relayer that sent it. */
export interface AttributedSweepReceipt {
  peerId: string
  payload: SweepReceiptPayload
}

/**
 * Whether `next` replaces `current` as the receipt kept for a sweep. A refusal from a relayer other
 * than the one that took the sweep (one offered it earlier, answering late) does not hide its progress.
 */
export function supersedesSweepReceipt(current: AttributedSweepReceipt | null | undefined, next: AttributedSweepReceipt): boolean {
  if (!current || current.payload.authNonce.toLowerCase() !== next.payload.authNonce.toLowerCase()) return true
  return current.payload.status === 'rejected' || next.payload.status !== 'rejected' || current.peerId === next.peerId
}

export function minTopupBaseUnits(creditLimit: bigint): bigint {
  const share = creditLimit / TOPUP_LIMIT_DIVISOR
  return share > MIN_TOPUP_BASE_UNITS ? share : MIN_TOPUP_BASE_UNITS
}

/** A configured `maxReserveAmountUsdc` (base units) as the watcher's session reserve; undefined (the $1 default) when unset or malformed. */
export function reserveBaseUnits(value: string | undefined): bigint | undefined {
  return value && /^\d+$/.test(value) && BigInt(value) > 0n ? BigInt(value) : undefined
}

/** A payer's signed USDC transfer into this wallet (an x402 top-up), to land with its sweep: the wire's funding, its value a bigint. */
export type FundedTopup = Omit<SweepFundingPayload, 'value'> & { value: bigint }

/**
 * Why a funded top-up was refused or not settled. Nothing moved, except for `pending`.
 * busy — another sweep of this wallet is still running.
 * expiring — the payment expires too soon for a relayer to take it.
 * below-minimum — the amount does not cover the relay fee and the first-deposit floor.
 * credit-limit — the credits would pass the wallet's credit limit; `maxBaseUnits` is the most it takes now.
 * no-relayer — no connected peer relays funded sweeps.
 * not-settled — every relayer refused it before sending anything, or it expired without landing: it never will.
 * pending — offered and not proven either way yet: it can land until `validBefore` (or it landed and the
 *   chain cannot show it yet). The same payment, sent again, answers how it went; a new one could charge
 *   the payer twice.
 * unknown — asked only to check, about a payment this buyer has not offered and that has not landed.
 * used — the chain shows the payer's authorization used without paying this wallet (cancelled, say).
 */
export const FUNDED_TOPUP_ERROR_CODES = ['busy', 'expiring', 'below-minimum', 'credit-limit', 'no-relayer', 'not-settled', 'pending', 'unknown', 'used'] as const
export type FundedTopupErrorCode = typeof FUNDED_TOPUP_ERROR_CODES[number]

export class FundedTopupError extends Error {
  constructor(
    readonly code: FundedTopupErrorCode,
    message: string,
    readonly details: { maxBaseUnits?: bigint; validBefore?: number } = {},
  ) {
    super(message)
  }
}

/** The buyer's answer to a funded top-up (`POST /_antseed/deposits/funded`), as the gateway reads it. */
export interface FundedTopupAnswer {
  ok?: boolean
  fundingTxHash?: string
  code?: FundedTopupErrorCode
  error?: string
  /** credit-limit: the most the wallet takes now, in base units. */
  maxBaseUnits?: string
  /** pending: when the payment stops being able to land (unix seconds). */
  validBefore?: number
}

function pendingError(funding: FundedTopup): FundedTopupError {
  return new FundedTopupError('pending', 'The payment is on its way and can still land. Send this same payment again to check; do not sign a new one.', { validBefore: funding.validBefore })
}

/** What the deposits contract allows a sweep into this wallet now. */
interface SweepLimits {
  /** Credits held: available plus reserved. */
  total: bigint
  available: bigint
  creditLimit: bigint
  /** How much more the credits may grow before the credit limit. */
  headroom: bigint
  fee: bigint
  /** The least a sweep takes: the relay fee plus the deposit floor. */
  minSweep: bigint
}

/** A funded top-up from untrusted JSON (the shape the sweep codec accepts); throws on anything else. */
export function parseFundedTopup(value: unknown): FundedTopup {
  const funding = decodeSweepFunding(value)
  return { ...funding, value: BigInt(funding.value) }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class DepositWatcher {
  private readonly _deps: DepositWatcherDeps
  private _timer: NodeJS.Timeout | null = null
  /**
   * The two kinds of active hold: the gateway console's heartbeat (a TTL that
   * runs out) and the desktop's / `antseed deposit`'s (held until demoted).
   * The watch stays active while either holds.
   */
  private _activeExpiry: NodeJS.Timeout | null = null
  private _heldUntilDemoted = false
  private _mode: DepositWatchMode = 'off'
  private _lingerDeadline = 0
  private _lastBalance = 0n
  private _sweepInFlight = false
  private _lastSweepAttemptAt = 0
  private _lastEvent: DepositWatchEvent | null = null
  private _seq = 0
  private _stopped = false
  private _minFirstDeposit: bigint | null = null
  /** Funded top-ups offered to relayers that have not landed yet, by payer and nonce. */
  private readonly _pendingFunding = new Set<string>()

  constructor(deps: DepositWatcherDeps) {
    this._deps = deps
  }

  get address(): string {
    return this._deps.address
  }

  get mode(): DepositWatchMode {
    return this._mode
  }

  status(): DepositWatcherStatus {
    return {
      mode: this._mode,
      address: this._deps.address,
      usdcBalance: this._lastBalance.toString(),
      sweepInFlight: this._sweepInFlight,
      lastEvent: this._lastEvent,
    }
  }

  /**
   * A deposit flow is on screen: poll fast, sweep existing funds promptly.
   * With `ttlMs` (the gateway console) it lapses to background unless
   * promoted again, so a page that closed without demoting does not keep the
   * fast poll forever; without it, it stays active until demoted.
   */
  promote(ttlMs: number | null = null): void {
    if (this._stopped) return
    this._setMode('active', DEPOSIT_WATCH_ACTIVE_INTERVAL_MS, { pollNow: true })
    if (ttlMs === null) {
      this._heldUntilDemoted = true
      return
    }
    this._clearActiveExpiry()
    this._activeExpiry = setTimeout(() => {
      this._activeExpiry = null
      if (this._mode === 'active' && !this._heldUntilDemoted) this._toBackground()
    }, ttlMs)
    this._activeExpiry.unref?.()
  }

  /**
   * The deposit flow closed: don't stop — deliveries (card/Fun purchases) can
   * land minutes later. Keep polling at the background cadence; once the
   * linger window passes with an empty wallet, fall back to the idle cadence
   * (or stop when idle polling is disabled). Releases only the hold taken
   * without a TTL: a gateway console's heartbeat keeps the watch active.
   */
  demote(): void {
    this._heldUntilDemoted = false
    if (this._mode === 'active' && this._activeExpiry) return
    this._toBackground()
  }

  /** Start the daemon's resting watch (auto-sweep). */
  startIdle(): void {
    this._setMode('idle', this._deps.idleIntervalMs ?? DEPOSIT_WATCH_IDLE_INTERVAL_MS, { pollNow: true })
  }

  stop(): void {
    this._stopped = true
    this._rest()
  }

  private _toBackground(): void {
    this._clearActiveExpiry()
    this._lingerDeadline = Date.now() + DEPOSIT_WATCH_LINGER_MS
    this._setMode('background', DEPOSIT_WATCH_BACKGROUND_INTERVAL_MS)
  }

  /** Stop polling until promoted again (auto-sweep off: nothing to watch once the flow is over). */
  private _rest(): void {
    this._clearTimer()
    this._clearActiveExpiry()
    this._heldUntilDemoted = false
    this._mode = 'off'
    this._deps.scheduler?.schedule(this, null)
  }

  /** Poll every `intervalMs`; `pollNow` also polls right away (debounced by a shared loop). */
  private _setMode(mode: Exclude<DepositWatchMode, 'off'>, intervalMs: number, options: { pollNow?: boolean } = {}): void {
    if (this._stopped) return
    this._clearTimer()
    this._mode = mode
    if (this._deps.scheduler) {
      this._deps.scheduler.schedule(this, intervalMs, options)
      return
    }
    this._timer = setInterval(() => { void this._poll() }, intervalMs)
    // A busy interval must never pile up sweeps; the in-flight guard makes
    // overlapping polls harmless, so unref keeps the timer from holding the
    // process open in one-shot commands.
    this._timer.unref?.()
    if (options.pollNow) void this._poll()
  }

  private _clearTimer(): void {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
  }

  private _clearActiveExpiry(): void {
    if (this._activeExpiry) {
      clearTimeout(this._activeExpiry)
      this._activeExpiry = null
    }
  }

  private _emit(event: Omit<DepositWatchEvent, 'seq' | 'at'>): void {
    this._lastEvent = { ...event, seq: ++this._seq, at: Date.now() }
    this._deps.onEvent?.(this._lastEvent)
  }

  private async _poll(): Promise<void> {
    if (this._stopped) return
    let balance: bigint
    try {
      balance = await this._deps.depositsClient.getUSDCBalance(this._deps.address)
    } catch {
      return // transient RPC failure — try again next tick
    }
    this.applyBalance(balance)
  }

  /** One observed hot-wallet balance (from this watcher's own read or a shared loop's batch). */
  applyBalance(balance: bigint): void {
    if (this._stopped) return
    if (this._mode === 'background') {
      if (balance > 0n || this._sweepInFlight) {
        this._lingerDeadline = Date.now() + DEPOSIT_WATCH_LINGER_MS
      } else if (Date.now() > this._lingerDeadline) {
        if (this._deps.idleIntervalMs === null) this._rest()
        else this._setMode('idle', this._deps.idleIntervalMs ?? DEPOSIT_WATCH_IDLE_INTERVAL_MS)
        return
      }
    }
    if (balance > this._lastBalance) {
      const delta = balance - this._lastBalance
      this._lastBalance = balance
      this._emit({ phase: 'received', amountBaseUnits: delta.toString() })
      void this.sweepNow()
    } else if (balance < this._lastBalance) {
      this._lastBalance = balance
    } else if (balance > 0n && !this._sweepInFlight && Date.now() - this._lastSweepAttemptAt > SWEEP_RETRY_COOLDOWN_MS) {
      // Funds from an earlier failed/partial sweep are still sitting in the
      // wallet — retry once the cooldown passes.
      void this.sweepNow()
    }
  }

  /** Sign and dispatch one sweep of the current hot-wallet balance. */
  async sweepNow(): Promise<void> {
    if (this._sweepInFlight) return
    this._sweepInFlight = true
    this._lastSweepAttemptAt = Date.now()
    try {
      await this._sweepOnce()
    } catch (err) {
      this._emit({ phase: 'error', error: err instanceof Error ? err.message : String(err) })
    } finally {
      this._sweepInFlight = false
    }
  }

  /**
   * Land a payer's transfer into this wallet together with its sweep (an x402 top-up): sign a
   * sweep of exactly the transferred amount and offer both to relayers that relay funded sweeps.
   * Resolves once the transfer is proven on-chain (the payer's authorization used by a transaction
   * that moved the amount into this wallet), with that transaction; the sweep is confirmed in the
   * background and reported as usual. Refuses, before anything moves, a top-up the deposits
   * contract would not credit or a relayer would not take in time (see {@link FundedTopupError}).
   *
   * The same payment sent again answers how it went, from the chain: landed, still `pending`, or
   * never to land. A sweep that fails after the transfer landed (the credit limit shrank meanwhile,
   * or gas rose past the fee) leaves the USDC in the wallet, and the watcher, kept polling until
   * then, sweeps it like any deposit: every top-up is at least the amount an ordinary sweep takes.
   */
  async fundedSweep(funding: FundedTopup, options: { checkOnly?: boolean } = {}): Promise<{ fundingTxHash: string }> {
    const landed = await this._landedFunding(funding)
    if (landed) return landed
    const key = fundingKey(funding)
    const expired = funding.validBefore <= Math.floor(Date.now() / 1000)
    if (expired) {
      this._pendingFunding.delete(key)
      throw new FundedTopupError('not-settled', 'The payment expired without landing, so it never will. Sign a new one.')
    }
    if (this._pendingFunding.has(key)) throw pendingError(funding)
    if (options.checkOnly) throw new FundedTopupError('unknown', 'This buyer has not offered that payment, and it has not landed.')
    if (!await this._claimSweep()) {
      throw new FundedTopupError('busy', 'A deposit into this wallet is still in progress. Try again in a minute.')
    }
    let handedOff = false
    try {
      // Checked after any wait for the lock, so what is left covers the offer and the relayer's margin.
      if (funding.validBefore - Math.floor(Date.now() / 1000) < RELAY_MIN_REMAINING_VALIDITY_SECS + FUNDED_DISPATCH_ALLOWANCE_SECS) {
        throw new FundedTopupError('expiring', 'The payment authorization expires too soon to settle. Sign a new one.')
      }
      const limits = await this._readLimits()
      const amount = funding.value
      // The relay's floor on a first deposit, applied to every top-up as the ordinary sweep applies
      // it, so USDC a failed sweep leaves in the wallet is always enough for that sweep to take.
      if (amount < limits.minSweep) {
        throw new FundedTopupError('below-minimum', `A top-up must cover the ${limits.fee} base unit relay fee and the ${limits.minSweep - limits.fee} base unit deposit minimum.`)
      }
      if (amount - limits.fee > limits.headroom) {
        const maxBaseUnits = limits.headroom > 0n ? limits.headroom + limits.fee : 0n
        throw new FundedTopupError('credit-limit', 'The top-up would pass this wallet\'s credit limit.', { maxBaseUnits })
      }

      const payload = await this._signSweep(amount, { ...funding, value: amount.toString() })
      this._emit({ phase: 'sweeping', amountBaseUnits: amount.toString() })
      // From here a relayer may have it: until the chain proves otherwise, it can land.
      this._pendingFunding.add(key)
      const dispatch = await this._offer(payload)
      const fundingTxHash = await this._waitForFunding(
        funding,
        payload.nonce,
        dispatch.submitted ? this._deps.fundingConfirmTimeoutMs ?? FUNDING_CONFIRM_TIMEOUT_MS : 0,
      )
      if (!fundingTxHash) {
        if (dispatch.offered === 0 || dispatch.declined) {
          this._pendingFunding.delete(key)
          if (dispatch.offered === 0) throw new FundedTopupError('no-relayer', 'No peer that settles top-ups is reachable right now.')
          throw new FundedTopupError('not-settled', 'Every relayer refused the top-up before sending anything. Nothing was charged.')
        }
        // A relayer started it, or stayed silent and still may: keep watching, so a late landing is swept.
        this._keepWatching()
        throw pendingError(funding)
      }

      // The transfer landed; the sweep is confirmed in the background, holding the sweep lock.
      this._pendingFunding.delete(key)
      handedOff = true
      this._keepWatching()
      void this._finishSweep({ initialTotal: limits.total, expectedNet: amount - limits.fee, fee: limits.fee, authNonce: payload.nonce })
        .catch((err: unknown) => this._emit({ phase: 'error', error: err instanceof Error ? err.message : String(err) }))
        .finally(() => { this._sweepInFlight = false })
      return { fundingTxHash }
    } finally {
      if (!handedOff) this._sweepInFlight = false
    }
  }

  /**
   * A payment whose authorization is used, answered from the chain: its transaction when it paid this
   * wallet, `used` when the chain shows it did not, and `pending` while the chain cannot show which yet
   * (its logs can trail its state). Null while the authorization is unused.
   */
  private async _landedFunding(funding: FundedTopup): Promise<{ fundingTxHash: string } | null> {
    const { relayClient, usdcAddress } = this._deps
    if (!await relayClient.isAuthorizationUsed(usdcAddress, funding.from, funding.nonce)) return null
    const proof = await relayClient.findFundingTransfer(usdcAddress, this._expectedTransfer(funding)).catch(() => null)
    if (!proof) throw pendingError(funding)
    this._pendingFunding.delete(fundingKey(funding))
    if (!proof.paid) throw new FundedTopupError('used', 'This payment authorization was used without paying this wallet.')
    // Its sweep may have failed, or never run (a late landing): sweep what is in the wallet.
    this._keepWatching()
    return { fundingTxHash: proof.txHash }
  }

  private _expectedTransfer(funding: FundedTopup): ExpectedFundingTransfer {
    return { from: funding.from, to: this._deps.address, value: funding.value, nonce: funding.nonce }
  }

  /**
   * Poll the chain after a funded top-up: keeps the watch on (as a closed deposit flow does) when
   * auto-sweep left it off, so USDC the top-up leaves in the wallet is swept.
   */
  private _keepWatching(): void {
    if (this._mode === 'off' && !this._stopped) this._toBackground()
  }

  /** Take the sweep lock, waiting up to FUNDED_SWEEP_QUEUE_MS for a sweep in flight; false when it stays taken. */
  private async _claimSweep(): Promise<boolean> {
    const deadline = Date.now() + FUNDED_SWEEP_QUEUE_MS
    while (this._sweepInFlight) {
      if (Date.now() >= deadline || this._stopped) return false
      await sleep(250)
    }
    this._sweepInFlight = true
    this._lastSweepAttemptAt = Date.now()
    return true
  }

  /**
   * The transaction that landed the payer's transfer, proven on-chain; the relayer's report only
   * says where to look first. Null once `timeoutMs` passes without proof. `used` when the chain shows
   * the payer's authorization used without paying this wallet.
   */
  private async _waitForFunding(funding: FundedTopup, sweepNonce: string, timeoutMs: number): Promise<string | null> {
    const { relayClient, usdcAddress } = this._deps
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (await relayClient.isAuthorizationUsed(usdcAddress, funding.from, funding.nonce).catch(() => false)) {
        const hint = (await this._deps.getReceipt(sweepNonce).catch(() => null))?.fundingTxHash
        const proof = await relayClient.findFundingTransfer(usdcAddress, this._expectedTransfer(funding), hint).catch(() => null)
        if (proof?.paid) return proof.txHash
        if (proof) {
          this._pendingFunding.delete(fundingKey(funding))
          throw new FundedTopupError('used', 'The payment authorization was used without paying this wallet.')
        }
      }
      if (Date.now() >= deadline) return null
      await sleep(SWEEP_POLL_INTERVAL_MS / 2)
    }
  }

  /** The deposits contract's limits on a sweep into this wallet now. */
  private async _readLimits(): Promise<SweepLimits> {
    const { depositsClient, relayClient, address } = this._deps
    const [deposits, creditLimit, fee, minFirstDeposit] = await Promise.all([
      depositsClient.getBuyerBalance(address),
      depositsClient.getBuyerCreditLimit(address),
      relayClient.fee(),
      this._readMinFirstDeposit(),
    ])
    const total = deposits.available + deposits.reserved
    return {
      total,
      available: deposits.available,
      creditLimit,
      headroom: creditLimit > total ? creditLimit - total : 0n,
      fee,
      minSweep: minFirstDeposit + fee,
    }
  }

  private async _sweepOnce(): Promise<void> {
    const [usdcBalance, limits] = await Promise.all([
      this._deps.depositsClient.getUSDCBalance(this._deps.address),
      this._readLimits(),
    ])
    const { headroom, fee, creditLimit } = limits

    // Below the sweepable minimum (fee, plus the contract's deposit floor —
    // applied to every sweep, not only the first, so dust never pays a relay
    // fee on its own) — keep waiting; more USDC may still be on the way. Say
    // so, so the UI can ask for the shortfall instead of spinning on "preparing".
    if (usdcBalance < limits.minSweep) {
      this._emitDeferred({
        reason: 'below-minimum',
        amountBaseUnits: usdcBalance.toString(),
        minRequiredBaseUnits: limits.minSweep.toString(),
      })
      return
    }

    // Deposits caps the credited balance at the buyer's credit limit; a net
    // amount past it would revert the whole sweep, so clamp and leave the
    // rest in the wallet for a later sweep.
    if (headroom === 0n) {
      this._emitDeferred({ reason: 'credit-limit' })
      return
    }
    // Headroom-clamped top-up: wait until a sizeable share of the limit is
    // free instead of sweeping small slivers repeatedly — or only the $1
    // minimum when the credits free to spend can no longer open a session.
    const sessionReserve = this._deps.sessionReserveBaseUnits ?? SESSION_RESERVE_BASE_UNITS
    const topupFloor = limits.available >= sessionReserve ? minTopupBaseUnits(creditLimit) : MIN_TOPUP_BASE_UNITS
    if (usdcBalance - fee > headroom && headroom < topupFloor) {
      this._emitDeferred({ reason: 'credit-limit' })
      return
    }
    let amount = usdcBalance
    if (amount - fee > headroom) amount = headroom + fee

    this._emit({ phase: 'sweeping', amountBaseUnits: amount.toString() })
    const payload = await this._signSweep(amount)
    const dispatch = await this._offer(payload)
    if (dispatch.offered === 0) {
      throw new Error('No deposit relayers are reachable right now. Your USDC is safe in the wallet — retrying automatically.')
    }
    // accepted === false means every relayer in the round declined (or stayed
    // silent) — fail fast into the watcher's retry instead of waiting out the
    // full confirmation window.
    if (!dispatch.accepted) {
      throw new Error('No deposit relayer accepted the request right now. Your USDC is safe in the wallet — retrying automatically.')
    }

    await this._finishSweep({ initialTotal: limits.total, expectedNet: amount - fee, fee, authNonce: payload.nonce })
  }

  /**
   * Sign a sweep of `amount` from this wallet into its deposits, carrying the payer's transfer for a
   * funded sweep. The single EIP-3009 signature, addressed to the relay contract, is the consent to
   * its immutable fixed FEE: no second signature.
   */
  private async _signSweep(amount: bigint, funding?: SweepRequestPayload['funding']): Promise<SweepRequestPayload> {
    const { relayClient, wallet } = this._deps
    // A wrong USDC domain (name/version differ per deployment) would produce
    // signatures the token silently rejects — refuse to sign.
    const usdcDomain = makeUsdcDomain(this._deps.evmChainId, this._deps.usdcAddress)
    if (!await relayClient.verifyUsdcDomain(this._deps.usdcAddress, usdcDomain)) {
      throw new Error('USDC EIP-712 domain mismatch — refusing to sign the sweep authorization.')
    }
    const nowSecs = Math.floor(Date.now() / 1000)
    const validAfter = nowSecs - 60
    const validBefore = nowSecs + SWEEP_AUTH_VALIDITY_SECS
    const { message, signature: sig3009 } = await buildReceiveAuthorization(wallet, usdcDomain, {
      to: this._deps.depositRelayAddress,
      value: amount,
      validAfter: BigInt(validAfter),
      validBefore: BigInt(validBefore),
    })
    return {
      version: 1,
      evmChainId: this._deps.evmChainId,
      relayAddress: this._deps.depositRelayAddress,
      from: this._deps.address,
      amount: amount.toString(),
      validAfter,
      validBefore,
      nonce: message.nonce,
      sig3009,
      ...(funding ? { funding } : {}),
    }
  }

  /**
   * Offer a sweep to the relayers, connecting to more of them once when none is reachable (ones that
   * relay funded sweeps, for a sweep that carries funding).
   */
  private async _offer(payload: SweepRequestPayload): Promise<SweepDispatch> {
    const dispatch = await this._deps.dispatch(payload)
    if (dispatch.offered > 0) return dispatch
    await (payload.funding ? this._deps.connectRelayers({ funded: true }) : this._deps.connectRelayers())
    return this._deps.dispatch(payload)
  }

  /** Wait for a dispatched sweep to land and report it credited (throws when it does not land in time). */
  private async _finishSweep(params: { initialTotal: bigint; expectedNet: bigint; fee: bigint; authNonce: string }): Promise<void> {
    const { depositsClient, address } = this._deps
    const result = await this._waitForConfirmation(params)
    if (!result) {
      throw new Error('The deposit was not confirmed in time. Your USDC is safe in the wallet — retrying automatically.')
    }

    this._lastBalance = await depositsClient.getUSDCBalance(address).catch(() => 0n)
    this._emit({
      phase: 'credited',
      amountBaseUnits: result.credited.toString(),
      ...(result.txHash ? { txHash: result.txHash } : {}),
    })
    // The on-chain fallbacks often confirm before the relayer's 'confirmed'
    // receipt (the only carrier of the tx hash) arrives. Never delay the
    // credited status for it — backfill the hash when the receipt lands.
    if (!result.txHash) {
      void this._pollReceipt(params.authNonce, 15_000, 1_000, (receipt) => receipt.txHash).then((txHash) => {
        if (!txHash || this._stopped) return
        this._emit({ phase: 'credited', amountBaseUnits: result.credited.toString(), txHash })
      })
    }
  }

  /** Emit a deferral once — the 60s retry would otherwise repeat it forever. */
  private _emitDeferred(event: Omit<DepositWatchEvent, 'seq' | 'at' | 'phase'>): void {
    const last = this._lastEvent
    if (
      last?.phase === 'deferred'
      && last.reason === event.reason
      && last.amountBaseUnits === event.amountBaseUnits
      && last.minRequiredBaseUnits === event.minRequiredBaseUnits
    ) return
    this._emit({ phase: 'deferred', ...event })
  }

  private async _readMinFirstDeposit(): Promise<bigint> {
    if (this._minFirstDeposit !== null) return this._minFirstDeposit
    const { depositsClient } = this._deps
    if (!depositsClient.getMinBuyerDeposit) return MIN_FIRST_DEPOSIT_BASE_UNITS
    try {
      this._minFirstDeposit = await depositsClient.getMinBuyerDeposit()
      return this._minFirstDeposit
    } catch (err) {
      log(`MIN_BUYER_DEPOSIT read failed, assuming ${MIN_FIRST_DEPOSIT_BASE_UNITS} base units: ${err instanceof Error ? err.message : String(err)}`)
      return MIN_FIRST_DEPOSIT_BASE_UNITS // transient — re-read next sweep
    }
  }

  // Source of truth is on-chain: a matching SweepExecuted relay event, the
  // consumed EIP-3009 authorization, or the deposits-balance increase. Relayer
  // receipts only surface the txHash faster (or, rejected after submitting,
  // end the wait early); zero receipts must be tolerated.
  private async _waitForConfirmation(params: {
    initialTotal: bigint
    expectedNet: bigint
    fee: bigint
    authNonce: string
  }): Promise<{ credited: bigint; txHash?: string } | null> {
    const { initialTotal, expectedNet, fee, authNonce } = params
    const { depositsClient, relayClient, address } = this._deps
    const deadline = Date.now() + SWEEP_CONFIRM_TIMEOUT_MS
    let txHash: string | undefined

    while (Date.now() < deadline) {
      const receipt = await this._deps.getReceipt(authNonce).catch(() => null)
      if (receipt?.txHash) txHash = receipt.txHash

      if (txHash) {
        const confirmation = await relayClient.getSweepConfirmation(txHash, {
          buyer: address,
          deposited: expectedNet,
          fee,
          authNonce,
        }).catch(() => null)
        if (confirmation) {
          return { credited: confirmation.deposited, txHash: confirmation.txHash }
        }
      }

      const authorizationUsed = await relayClient.isAuthorizationUsed(this._deps.usdcAddress, address, authNonce).catch(() => false)
      if (authorizationUsed) {
        return { credited: expectedNet, ...(txHash ? { txHash } : {}) }
      }

      const current = await depositsClient.getBuyerBalance(address).catch(() => null)
      if (current && current.available + current.reserved >= initialTotal + expectedNet) {
        return { credited: current.available + current.reserved - initialTotal, ...(txHash ? { txHash } : {}) }
      }

      // Not on-chain, and the relayer that took it says it could not submit it: retry with another
      // relayer instead of waiting out the window.
      if (receipt?.status === 'rejected' && !txHash) {
        throw new Error('The relayer could not submit the deposit. Your USDC is safe in the wallet — retrying with another relayer.')
      }

      await sleep(SWEEP_POLL_INTERVAL_MS)
    }
    return null
  }

  /** A field of the relayer's receipt for `authNonce`, polled every `intervalMs` until it is set or `graceMs` passes. */
  private async _pollReceipt(
    authNonce: string,
    graceMs: number,
    intervalMs: number,
    pick: (receipt: SweepReceiptPayload) => string | undefined,
  ): Promise<string | undefined> {
    const deadline = Date.now() + graceMs
    while (Date.now() < deadline) {
      const receipt = await this._deps.getReceipt(authNonce).catch(() => null)
      const value = receipt ? pick(receipt) : undefined
      if (value) return value
      await sleep(intervalMs)
    }
    return undefined
  }
}

function fundingKey(funding: FundedTopup): string {
  return `${funding.from.toLowerCase()}:${funding.nonce.toLowerCase()}`
}
