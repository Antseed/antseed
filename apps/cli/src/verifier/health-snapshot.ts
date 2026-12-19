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
  /** Checksummed auditor address this watch session monitors when explicitly selected (`--auditor` or `--keystore`). */
  auditor?: string
  /** `--once`: its process is gone between ticks on purpose. */
  once?: true
}

export interface EpochHealth {
  epoch: string
  /** Unix seconds. */
  endsAt: number
  /** Models with results of this epoch that are not on-chain yet, as the latest submit saw it. */
  unsubmittedModels: string[]
  /** Seconds left, at `confirmationCheckedAt`, to answer the most urgent DIFF waiting for this auditor. */
  minConfirmationRemainingSec: number | null
  /** Unix ms. */
  confirmationCheckedAt: number | null
}

export type RunHealthKind = 'ok' | 'deposit_shortfall' | 'rpc_error' | 'failed'

export interface RunHealth {
  at: number
  ok: boolean
  kind: RunHealthKind
  consecutiveRpcErrors: number
  message: string | null
  failedModels: string[]
  depositShortfall: string | null
}

export type SubmitHealthKind = 'ok' | 'gas_out' | 'stuck_tx' | 'rpc_error' | 'failed'

export interface UnsentEpochNotice {
  epoch: string
  summary: string
  discoveredEpoch?: string
}

export interface SubmitHealth {
  at: number
  ok: boolean
  kind: SubmitHealthKind
  consecutiveStuckTicks: number
  consecutiveRpcErrors: number
  pendingTxCount: number
  message: string | null
  /** The auditor's ETH on Base as a submit last read it; null when none has. */
  ethBalanceWei: string | null
  /** When `ethBalanceWei` was actually read from the chain; null before any read. */
  ethBalanceAt?: number | null
  auditorAddress: string | null
  /** True when `submit` fell back to the buyer signing identity instead of a separate auditor keystore. */
  usesBuyerIdentity?: boolean
  /** Active gas-out failure; stays set across unrelated errors until a send succeeds or a fresh balance exceeds it. */
  gasOut?: { at: number; balanceWei: string | null } | null
  /** Results of an earlier epoch that never reached the chain (shown as active in Console until this epoch submits or ends). */
  unsentPreviousEpoch: UnsentEpochNotice | null
}

/** Times are Unix ms unless a field says otherwise. */
export interface VerifierHealthV1 {
  version: 1
  updatedAt: number
  watch?: WatchHealth
  epoch?: EpochHealth
  run?: RunHealth
  submit?: SubmitHealth
  /**
   * Durable ring of expired epochs whose results never reached the chain. Kept independently of
   * `submit` so a later successful submit never erases a notice before an offline gateway sees it.
   */
  unsentEpochs?: UnsentEpochNotice[]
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
