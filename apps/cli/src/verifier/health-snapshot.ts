/**
 * Read-only types, paths, and readers for `<evidence>/health.json`.
 * Kept separate from `health.ts` so the gateway alert poller reads the snapshot without importing
 * verifier run-status writers, error classifiers, or submit bookkeeping.
 */
import { join } from 'node:path'
import { readJsonIfExists } from './atomic-files.js'

export interface WatchHealth {
  pid: number
  intervalMs: number
  startedAt: number
  lastTickStartedAt: number
  /** The end of the last finished tick; null before the first one. */
  lastTickFinishedAt: number | null
  /** Last meaningful audit/build progress during an active tick; reset when a new tick starts. */
  lastProgressAt?: number | null
  tickCount: number
  /** `--once`: its process is gone between ticks on purpose. */
  once?: true
}

/** What a scan for the confirmations asked of this auditor found. No seller or service: those stay in the local output. */
export interface ConfirmationScan {
  /** Chain time, in Unix seconds, when the first of their turns passes to another auditor or the epoch ends; null when none waits. */
  endsAt: number | null
  /** Unix ms when it started. */
  checkedAt: number
  /** The chain time of the scan, in Unix seconds; it can lag the local clock. */
  chainNow: number
}

export interface EpochHealth {
  epoch: string
  /** Unix seconds. */
  endsAt: number
  /** Models with results of this epoch that are not on-chain yet, as the latest submit saw it. */
  unsubmittedModels: string[]
  /** Unix ms when a run last added each of them, by model name in lower case. */
  unsubmittedAddedAt?: Record<string, number>
  /** The latest scan of this epoch for this auditor's confirmations; null before one. */
  confirmation: ConfirmationScan | null
}

export type RunHealthKind = 'ok' | 'deposit_shortfall' | 'rpc_error' | 'failed'

export interface RunHealth {
  at: number
  ok: boolean
  kind: RunHealthKind
  consecutiveRpcErrors: number
  /** One of the fixed reasons of `health.ts`, with model names; never an error's own text. */
  message: string | null
  failedModels: string[]
  depositShortfall: string | null
  /** The epoch the outcome is from, when known. */
  epoch?: string
}

export type SubmitHealthKind = 'ok' | 'gas_out' | 'stuck_tx' | 'rpc_error' | 'failed'

export interface SubmitHealth {
  at: number
  ok: boolean
  kind: SubmitHealthKind
  consecutiveStuckTicks: number
  consecutiveRpcErrors: number
  pendingTxCount: number
  /** The wallet `pendingTxCount` was read for: the signer may change before its transaction is mined. */
  pendingTxFrom?: string | null
  /** As `RunHealth.message`. */
  message: string | null
  /** The auditor's ETH on Base as the last submit that read it found it; null when none has. */
  ethBalanceWei: string | null
  /** The wallet the last submit signed with. Local only: no alert, webhook or console response carries it. */
  auditorAddress: string | null
  /** True when `submit` fell back to the buyer signing identity instead of a separate auditor keystore. */
  usesBuyerIdentity?: boolean
  /** An out-of-gas failure and the balance read after it; it stays across unrelated errors until a send succeeds or the balance grows. */
  gasOut: { balanceWei: string | null } | null
  /**
   * Results of the previous epoch that never reached the chain; kept until this epoch ends, so a gateway that was down
   * still alerts them. `settled` once a later submit went through: the console shows them no more.
   */
  unsentPreviousEpoch: { epoch: string; summary: string; settled?: true } | null
  /** Unix ms of the failure `verifier exchange` recorded, not `submit`: a later exchange ends it. Absent otherwise. */
  exchangeFailedAt?: number
}

/** Times are Unix ms unless a field says otherwise. */
export interface VerifierHealthV1 {
  version: 1
  updatedAt: number
  watch?: WatchHealth
  epoch?: EpochHealth
  run?: RunHealth
  submit?: SubmitHealth
}

/** Set by `verifier watch` on its child `run` and `submit` processes so they always record health. */
export const VERIFIER_WATCH_ENV = 'ANTSEED_VERIFIER_WATCH'

/** Whether this process is a `run` or `submit` that `verifier watch` started. */
export function isVerifierWatchChild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[VERIFIER_WATCH_ENV] === '1' || env[VERIFIER_WATCH_ENV] === 'no-submit'
}

/** Below this an auditor wallet counts as low on gas: 0.001 ETH. */
export const LOW_GAS_WEI = 1_000_000_000_000_000n

export function verifierEvidenceDir(config: { evidenceDir?: string } | undefined, dataDir: string): string {
  return config?.evidenceDir ?? join(dataDir, 'verifier', 'evidence')
}

export function verifierHealthPath(evidenceDir: string): string {
  return join(evidenceDir, 'health.json')
}

export function verifierWatchLockPath(evidenceDir: string): string {
  return join(evidenceDir, '.watch.lock')
}

export function verifierRunLockPath(evidenceDir: string): string {
  return join(evidenceDir, '.run.lock')
}

/** Whether `watch` is currently inside an unfinished tick. Shared by progress recording and stall checks. */
export function isWatchTickActive(watch: Pick<WatchHealth, 'lastTickStartedAt' | 'lastTickFinishedAt'>): boolean {
  return watch.lastTickFinishedAt === null || watch.lastTickStartedAt > watch.lastTickFinishedAt
}

/** Reads and checks the snapshot's version; returns null when missing or another version, and throws on read/parse errors. */
export async function readVerifierHealthFile(evidenceDir: string): Promise<VerifierHealthV1 | null> {
  const value = await readJsonIfExists<VerifierHealthV1>(verifierHealthPath(evidenceDir))
  return value?.version === 1 ? value : null
}

/** The snapshot, or null when there is none this version can read. */
export async function readVerifierHealth(evidenceDir: string): Promise<VerifierHealthV1 | null> {
  return readVerifierHealthFile(evidenceDir).catch(() => null)
}
