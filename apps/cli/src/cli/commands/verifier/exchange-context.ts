import { rm } from 'node:fs/promises'
import type { AbstractSigner } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import type { OwnState } from '../../../verifier/channel/own-state.js'
import type { ChannelView } from '../../../verifier/channel/view.js'
import type { TestTimingConfig } from '../../../verifier/test-timing.js'
import type { SubmitErrorStage, SubmitStageError } from '../../../verifier/health.js'
import { asError } from '../../../verifier/utils.js'
import type { SendHealth } from './submit-health.js'
import type { PreparedItem } from './submit-v2.js'
import type { EpochWindow, PublicationTarget } from './submit-workflow.js'

/** A finished audit that goes to the other auditors, before it is signed. */
export interface AuditToHold {
  item: PreparedItem
  /** Signs it and uploads its evidence encrypted. */
  sign: () => Promise<OwnState['audits'][number]>
  /** Throws when it may no longer be shared as it is. */
  checkAgain: () => Promise<void>
}

/** What one `verifier exchange` works with. */
export interface ExchangeContext {
  config: AntseedConfig
  suite: VerificationV2Suite
  signer: AbstractSigner
  auditor: string
  window: EpochWindow
  /** Unix seconds on the chain's clock. */
  now: () => Promise<number>
  dataDir: string
  evidenceDir: string
  banksDir: string
  target: PublicationTarget | null
  /** The only gateway other auditors' evidence is read from; the public ones when unset. */
  ipfsGateway?: string | undefined
  rpcUrl?: string
  testTiming: TestTimingConfig | null
  /** Once aborted, no further audit is prepared or sent. */
  signal?: AbortSignal
  /** What this exchange tells the health snapshot. */
  health: SendHealth
  /** What this auditor holds. A module changes it in place and calls `save`. */
  own: OwnState
  ownDirectory: string
  save: () => Promise<void>
  /** What the channel says now, this auditor's own state included. */
  view: () => Promise<ChannelView>
  /**
   * Posts this auditor's state and reads the others' again. After every change of `own`, every upload and every fetch: those take
   * minutes, and an auditor without a post for an hour counts as offline, to itself too.
   */
  share: () => Promise<void>
  /** Audits signed earlier that no other auditor got. `hold` prepares them again, and takes one from here if it is still the same. */
  unshared: readonly OwnState['audits'][number][]
  /**
   * All billing audits of a model where one shows a DIFF that no other auditor knows yet (`unsharedDiffs`). Billing's
   * `hold` leaves them here, and KBF's, right after it, shares them at once with the model audits that carry the DIFF, or
   * not at all.
   */
  billingWithDiff: AuditToHold[]
  /** One list from each module that looked: its models with something left to submit that is not held. */
  unsubmitted: string[][]
  /** The models (lower case) a run is working on, or null while that is unknown. */
  workingModels: () => Promise<Set<string> | null>
}

/** One verification module's part of an exchange. */
export interface ExchangeModule {
  /** The role an auditor needs for it (`AUDITOR_ROLE`). */
  role: number
  /** Drops what is on-chain by now, after noting it in this auditor's records. */
  settle(context: ExchangeContext): Promise<void>
  /** Takes on the confirmations this auditor is asked for, and signs and shares finished audits that go to the others first. */
  hold(context: ExchangeContext): Promise<void>
  /** Sends every audit that is ready, this auditor's and the others'. */
  send(context: ExchangeContext): Promise<void>
}

/** A failed step of an exchange, with each error the health snapshot gets for it; none for another auditor's fault. */
export class ExchangeFailure extends Error {
  constructor(message: string, readonly errors: readonly SubmitStageError[]) {
    super(message)
  }
}

export function stageErrorsOf(error: unknown, model?: string): SubmitStageError[] {
  const errors = error instanceof ExchangeFailure ? error.errors : [{ stage: 'exchange' as const, error }]
  return errors.map((entry) => ({ ...(model ? { model } : {}), ...entry }))
}

/** Does one part of a step, whose error then says at which stage it stopped. */
export async function inStage<T>(stage: SubmitErrorStage, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw new ExchangeFailure(asError(error).message, [{ stage, error }])
  }
}

/** Stops holding the audits `which` names, evidence packages included. */
export async function dropHeld(context: Pick<ExchangeContext, 'own' | 'save'>, which: (held: OwnState['audits'][number]) => boolean): Promise<void> {
  const dropped = context.own.audits.filter(which)
  if (dropped.length === 0) return
  context.own.audits = context.own.audits.filter((held) => !which(held))
  await context.save()
  await removePackages(context.own, dropped)
}

/** Removes the evidence packages of audits no longer held. Two contracts' audits of the same results share one. */
export async function removePackages(own: OwnState, dropped: OwnState['audits']): Promise<void> {
  for (const { packagePath } of dropped) {
    if (packagePath && !own.audits.some((held) => held.packagePath === packagePath)) await rm(packagePath, { force: true })
  }
}
