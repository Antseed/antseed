import chalk from 'chalk'
import { ZeroHash, getAddress, isError, type AbstractSigner } from 'ethers'
import { AUDITOR_ROLE, TEE_LEVEL, signTeeAudit, type TeeAuditMessage, type TeeAuditSubmission, type VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { chainNow } from '../../../verifier/chain-clock.js'
import { mayAuditorSend } from '../../../verifier/channel/bundle.js'
import { SignedTeeAuditSchema, type SignedTeeAudit } from '../../../verifier/channel/messages.js'
import { ownStateDirectory, saveOwnState, type HeldNone, type OwnState } from '../../../verifier/channel/own-state.js'
import { ANSWER_SECONDS, hasLapsed, isOnline, overdueAt } from '../../../verifier/channel/reports.js'
import { loadChannelView, type ChannelView } from '../../../verifier/channel/view.js'
import { loadBuyerProxySnapshot } from '../../../verifier/model-run.js'
import { revertReason } from '../../../verifier/publish/outcome.js'
import { advertisesTee, attestTeeFromProxy, type TeeAttestOutcome, type WaitingNones } from '../../../verifier/publish/tee-live.js'
import { asError, peerComparisonKey } from '../../../verifier/utils.js'
import type { SubmitStageError } from '../../../verifier/health.js'
import { ExchangeFailure, inStage, stageErrorsOf, type ExchangeContext, type ExchangeModule } from './exchange-context.js'
import { assertChannelRebuilt, pendingTransactionReason } from './submit-v2.js'
import { sendWithBalance } from './submit-health.js'
import { waitForSubmitLock } from './submit-workflow.js'

/**
 * The TEE attestations' part of `verifier exchange`. Only a NONE goes to the other auditors first: every other TEE
 * auditor in reach checks the seller once, and the contract's quorum of NONEs is sent in one transaction. After a day
 * without one, the NONE's auditor checks the seller again and sends it alone, unless the seller passes now.
 */
export const teeExchange: ExchangeModule = { role: AUDITOR_ROLE.TEE_ATTESTATION, settle, hold, send }

/** `WaitingNones` for the commands that check sellers: a NONE waits while the channel works, and `exchange` shares it. */
export function waitingNones({ suite, signer, config, dataDir, evidenceDir }: {
  suite: VerificationV2Suite; signer: AbstractSigner; config: AntseedConfig; dataDir: string; evidenceDir: string
}): WaitingNones {
  const load = async () => loadChannelView({
    suite, config: config.verifier, dataDir, epoch: await suite.registry.currentEpoch(), auditor: await signer.getAddress(),
  })
  const endOf = async (epoch: number) => Number(await suite.registry.epochStartTime(BigInt(epoch) + 1n))
  const isWaiting = async ({ audit, shared }: HeldNone, { usable }: ChannelView) => (
    (shared || usable) && await chainNow(suite.provider) < overdueAt(audit, await endOf(audit.epoch))
  )
  /** `exchange` changes the same file. */
  const change = async <T>(step: (view: ChannelView, save: () => Promise<void>) => Promise<T>): Promise<T | null> => {
    const lock = await waitForSubmitLock(evidenceDir)
    if (!lock) throw new Error('a `verifier submit` or `exchange` is still running on this data dir; run again later')
    try {
      const view = await load()
      const chainId = Number((await suite.provider.getNetwork()).chainId)
      return view && await step(view, () => saveOwnState(ownStateDirectory(dataDir, chainId, suite.auditorRegistry.contractAddress), view.own))
    } finally {
      await lock.release()
    }
  }
  return {
    waits: async (agentId, owner) => {
      const view = await load()
      const held = view ? noneOn(view.own, agentId) : undefined
      if (!view || !held || !isSameRound(held.audit, { owner, round: await suite.tee!.currentRound(agentId) })) return false
      return isWaiting(held, view)
    },
    hold: async (none) => {
      if (!await load()) return false
      return await change(async (view, save) => {
        assertChannelRebuilt(view, await chainNow(suite.provider))
        const held = noneOn(view.own, BigInt(none.agentId))
        if (held && isSameRound(held.audit, none)) return isWaiting(held, view)
        const now = await chainNow(suite.provider)
        // On-chain already, one warned the seller. And in the epoch's last day there is no time to wait.
        if (!view.usable || now >= await endOf(view.own.epoch) - ANSWER_SECONDS || await reportedNones(suite, none) > 0) return false
        view.own.nones = [...view.own.nones.filter((entry) => entry !== held), await signNone(suite, signer, none, now)]
        await save()
        return true
      }) ?? false
    },
    drop: async (agentId) => {
      const view = await load()
      if (!view || !noneOn(view.own, agentId)) return
      await change(async ({ own }, save) => {
        own.nones = own.nones.filter(({ audit }) => BigInt(audit.agentId) !== agentId)
        await save()
      })
    },
  }
}

/** Drops the NONEs that this auditor's payout address has on-chain by now, and those whose attestation is gone. */
async function settle(context: ExchangeContext): Promise<void> {
  const { own, suite, window } = context
  const kept: HeldNone[] = []
  for (const held of own.nones) {
    const latest = await suite.tee!.latestAttestation(BigInt(held.audit.agentId))
    const isAttested = latest.level !== TEE_LEVEL.NONE && window.epoch < latest.validUntilEpoch && latest.owner === held.audit.owner
    if (isAttested && await refusal(context, held.audit) !== 'AlreadyReported') kept.push(held)
    else console.log(chalk.green(`agent ${held.audit.agentId}: this auditor's NONE is on-chain, or there is no attestation left to revoke`))
  }
  if (kept.length === own.nones.length) return
  own.nones = kept
  await context.save()
}

async function hold(context: ExchangeContext): Promise<void> {
  const { own, auditor } = context
  const { audits, payouts } = await openNones(context)
  // Its round is over, or it lapsed: it counts no longer, and the seller is checked again.
  const stale = own.nones.filter(({ audit }) => !audits.includes(audit)).map(({ audit }) => audit)
  if (stale.length > 0) {
    own.nones = own.nones.filter(({ audit }) => audits.includes(audit))
    await context.save()
  }
  const isAnswered = (none: SignedTeeAudit) => own.answers.some((answer) => (
    answer.kind === 'tee' && answer.to === none.auditor && answer.agentId === none.agentId && answer.owner === none.owner
    && answer.round === none.round && answer.answeredAt >= none.finishedAt
  ))
  const requests = audits.filter((none) => payouts.get(none.auditor) !== payouts.get(auditor) && !noneOn(own, BigInt(none.agentId)) && !isAnswered(none))
  const failures: string[] = []
  const errors: SubmitStageError[] = []
  const checked = new Set<string>()
  for (const { agentId, owner } of [...stale, ...requests]) {
    if (context.signal?.aborted) break
    if (checked.has(agentId)) continue
    checked.add(agentId)
    try {
      const result = await check(context, { agentId, owner })
      if (result?.record && !result.record.inconclusive && result.record.level !== TEE_LEVEL.NONE) {
        const { level } = result.record
        const answeredAt = await context.now()
        const answers = requests.filter((none) => none.agentId === agentId).map((none) => ({
          kind: 'tee' as const, agentId, owner: none.owner, round: none.round, to: none.auditor, level, answeredAt,
        }))
        own.answers = [...own.answers.filter((old) => !answers.some(({ to }) => old.kind === 'tee' && old.agentId === agentId && old.to === to)), ...answers]
        await context.save()
      }
    } catch (error) {
      failures.push(`agent ${agentId}: ${asError(error).message}`)
      errors.push(...stageErrorsOf(error))
    }
    // Also without a change: a check takes up to a minute, and an auditor that posts nothing for an hour counts as offline.
    await context.share()
  }
  if (failures.length > 0) throw new ExchangeFailure(failures.join('; '), errors)
}

async function send(context: ExchangeContext): Promise<void> {
  const { own, suite, auditor, window } = context
  const tee = suite.tee!
  if ((await context.view()).tee.nones.length === 0) return
  const halted = await pendingTransactionReason(suite, auditor, undefined, context.health.report)
  if (halted) throw new ExchangeFailure(halted, [])
  const quorum = await tee.quorum()
  const failures: string[] = []
  const errors: SubmitStageError[] = []
  const { audits, payouts } = await openNones(context)
  for (const agentId of new Set(audits.map((none) => none.agentId))) {
    if (context.signal?.aborted) break
    try {
      const nones = audits.filter((none) => none.agentId === agentId)
      const reported = await reportedNones(suite, nones[0]!)
      // One vote per payout address, and none beyond the quorum: that one ends the round, and the contract would refuse the rest.
      const votes = nones.filter((none, index) => nones.findIndex((other) => payouts.get(other.auditor) === payouts.get(none.auditor)) === index)
        .slice(0, quorum - reported)
      if (reported > 0 || votes.length === quorum) {
        const { reports: { lastPostAt } } = await context.view()
        const now = await context.now()
        const online = (await suite.auditorRegistry.auditorsAt(window.epoch, AUDITOR_ROLE.TEE_ATTESTATION)).filter((entry) => isOnline(lastPostAt.get(entry), now))
        if (mayAuditorSend({ audits: votes, readyAt: votes.at(-1)!.finishedAt }, auditor, online, now)) await submit(context, votes)
        continue
      }
      const mine = noneOn(own, BigInt(agentId))
      if (!mine || !nones.includes(mine.audit)) continue
      if (await context.now() < overdueAt(mine.audit, window.endsAt)) {
        const passes = (await context.view()).tee.answers.filter((answer) => (
          answer.to === auditor && answer.agentId === agentId && answer.round === mine.audit.round && answer.answeredAt >= mine.audit.finishedAt
        ))
        console.log(chalk.dim(`agent ${agentId}: this auditor's NONE waits for another auditor's; ${passes.length} found that the seller passes`))
        continue
      }
      await check(context, mine.audit)
      if (own.nones.includes(mine)) await submit(context, [mine.audit])
      else await context.share()
    } catch (error) {
      failures.push(`agent ${agentId}: ${asError(error).message}`)
      errors.push(...stageErrorsOf(error))
    }
  }
  await settle(context)
  if (failures.length > 0) throw new ExchangeFailure(failures.join('; '), errors)
}

async function submit({ suite, signer, auditor, health }: ExchangeContext, nones: readonly SignedTeeAudit[]): Promise<void> {
  const reports = nones.map((none) => submissionOf(auditor, none))
  const { hash } = await inStage('transaction', async () => {
    await suite.tee!.simulateSubmit(auditor, reports)
    return sendWithBalance(health, suite, auditor, () => suite.tee!.submitTeeAttestations(signer, reports))
  })
  health.report.sent = true
  console.log(chalk.green(`agent ${nones[0]!.agentId}: submitted the NONE of ${nones.length} auditor(s) (${hash})`))
}

/** Every auditor's NONEs that the contract takes now and that did not lapse, oldest first, and the auditors' payout addresses. */
async function openNones(context: ExchangeContext): Promise<{ audits: SignedTeeAudit[]; payouts: Map<string, string> }> {
  const { suite, auditor, window } = context
  const now = await context.now()
  const audits: SignedTeeAudit[] = []
  const payouts = new Map([[auditor, await suite.auditorRegistry.payoutOfAt(auditor, window.epoch)]])
  for (const none of [...(await context.view()).tee.nones].sort((left, right) => left.finishedAt - right.finishedAt)) {
    if (hasLapsed(none, now, window.endsAt) || await refusal(context, none)) continue
    audits.push(none)
    if (!payouts.has(none.auditor)) payouts.set(none.auditor, await suite.auditorRegistry.payoutOfAt(none.auditor, window.epoch))
  }
  return { audits, payouts }
}

/** Why the contract does not take the NONE now, or null. Throws when that can't be read. */
async function refusal({ suite, auditor }: ExchangeContext, none: SignedTeeAudit): Promise<string | null> {
  const tee = suite.tee!
  try {
    await tee.simulateSubmit(auditor, [submissionOf(auditor, none)])
    return null
  } catch (error) {
    if (!isError(error, 'CALL_EXCEPTION') && !tee.errorName(error)) throw error
    return revertReason(error, (entry) => tee.errorName(entry))
  }
}

/** As this auditor sends it: its own goes without the signature. */
function submissionOf(auditor: string, none: SignedTeeAudit): TeeAuditSubmission {
  return { ...none, signature: none.auditor === auditor ? '0x' : none.signature }
}

/**
 * Checks the seller now and reports an attestation at once, while a NONE is held here. Null when the running buyer
 * can't check it: it did not discover the seller, or the seller no longer advertises a TEE.
 */
async function check(context: ExchangeContext, { agentId, owner }: Pick<SignedTeeAudit, 'agentId' | 'owner'>): Promise<TeeAttestOutcome | null> {
  const { own, suite, signer, dataDir, evidenceDir, health } = context
  const snapshot = await loadBuyerProxySnapshot(dataDir)
  // Only sellers that use their own wallet are attested, so the owner's address is the peer id.
  if (!snapshot.peers.some((peer) => peerComparisonKey(peer.peerId) === peerComparisonKey(owner) && advertisesTee(peer))) {
    console.log(chalk.dim(`agent ${agentId}: the running buyer can't check this seller's TEE now`))
    return null
  }
  const nones: WaitingNones = {
    waits: async () => false,
    hold: async (none) => {
      if (BigInt(none.epoch) !== context.window.epoch) throw new Error('the epoch is over')
      if (!noneOn(own, BigInt(agentId))) own.nones.push(await signNone(suite, signer, none, await context.now()))
      await context.save()
      return true
    },
    drop: async () => {
      own.nones = own.nones.filter(({ audit }) => audit.agentId !== agentId)
      await context.save()
    },
  }
  const result = await attestTeeFromProxy({ suite, signer, dataDir, evidenceDir, peerId: owner, agentId: BigInt(agentId), loadSnapshot: async () => snapshot, nones })
  if (result.status === 'sent') {
    // Its gas is spent, so the balance is read again by the next submit or exchange.
    health.report.sent = true
    health.readBalance = undefined
  }
  console.log(chalk.cyan(`agent ${agentId}: checked the seller's TEE for the exchange: ${result.reason}`))
  return result
}

/** Whether two NONEs on one agent are votes for the same thing. */
function isSameRound(left: Pick<TeeAuditMessage, 'owner' | 'round'>, right: Pick<TeeAuditMessage, 'owner' | 'round'>): boolean {
  return left.owner === right.owner && BigInt(left.round) === BigInt(right.round)
}

function noneOn(own: OwnState, agentId: bigint): HeldNone | undefined {
  return own.nones.find(({ audit }) => BigInt(audit.agentId) === agentId)
}

/** How many NONEs count on-chain in the round of `none`. */
async function reportedNones({ tee }: VerificationV2Suite, none: Pick<TeeAuditMessage, 'epoch' | 'agentId' | 'owner' | 'round'>): Promise<number> {
  return tee!.reportCount(await tee!.reportKey(BigInt(none.epoch), BigInt(none.agentId), none.owner, TEE_LEVEL.NONE, ZeroHash, BigInt(none.round)))
}

async function signNone(suite: VerificationV2Suite, signer: AbstractSigner, none: TeeAuditMessage, now: number): Promise<HeldNone> {
  const signed = await signTeeAudit(signer, await suite.tee!.signingDomain(), none)
  return {
    shared: false,
    audit: SignedTeeAuditSchema.parse({
      ...signed, kind: 'tee', auditor: getAddress(signed.auditor), epoch: Number(signed.epoch), round: Number(signed.round), agentId: String(signed.agentId), finishedAt: now,
    }),
  }
}
