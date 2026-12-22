import { dirname, resolve } from 'node:path'
import { ZeroAddress, type AbstractSigner } from 'ethers'
import {
  AUDITOR_ROLE, BILLING_CHECK_BITS, BILLING_MAX_RESULTS, BILLING_VERDICT, billingCheckLabel,
  type BillingAuditsClient, type BillingServiceResult, type VerificationV2Suite,
} from '@antseed/node/payments'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import { revertReason } from './outcome.js'
import { BILLING_BIT_SOURCES, billingCheckFlags, describeBits, projectBilling } from './projection.js'
import {
  guardRows, pruneAuditToKept, recheckRows, rowAuditedAt, sameCheckCandidate, selfOwnedAgents, sortRows, withEvidenceVariant,
  type DroppedRow, type GuardedRow, type ModuleGuards, type RecheckInput,
} from './v2-common.js'

/**
 * The billing audit of one prepared model audit: each seller's billing flags alone (`projectBilling`), for the current
 * epoch only, as for KBF V2. Rows go out only when this auditor holds the billing role now, the agent is not its own or its
 * payout's, the report of its payout address this round (verdict or flags) differs, and the guards (`guardRows`) let it
 * through. A FAULT goes out only when its evidence is published (`allowFault`). The evidence holds exactly the rows sent
 * (`pruneAuditToKept`).
 */
export interface BillingPrepared {
  /** The audit with billing verdicts, or null when nothing of it can go out. */
  audit: PreparedModelAudit | null
  results: BillingServiceResult[]
  /** Why each sent row has its verdict, by `resultTimeKey`. */
  reasons: Record<string, string>
  dropped: DroppedRow[]
  reason: string | null
  /** Nothing can go out because the epoch moved on: its results are lost. */
  closed?: true
}

/** The billing audits of `suite`; throws when they are not configured. */
function billingOf(suite: VerificationV2Suite): BillingAuditsClient {
  if (!suite.billing) throw new Error('the billing audits are not configured (payments.crypto.billingAuditsAddress)')
  return suite.billing
}

export async function prepareBilling(input: {
  suite: VerificationV2Suite
  self: string
  audit: PreparedModelAudit
  /** False when the evidence is not published: a FAULT is then held, since no confirmer could read it. Default true. */
  allowFault?: boolean
} & Partial<ModuleGuards>): Promise<BillingPrepared> {
  const { suite, self, audit } = input
  const none = (reason: string): BillingPrepared => ({ audit: null, results: [], reasons: {}, dropped: [], reason })
  if (!suite.billing) return none('the billing audits are not configured')
  const { billing, auditorRegistry } = suite
  const epoch = await suite.registry.currentEpoch()
  if (audit.expectedEpoch !== epoch) {
    return { ...none(`the billing audits take only the current epoch (${epoch}); this audit is of epoch ${audit.expectedEpoch}`), closed: true }
  }
  if (!await auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.BILLING)) return none(`${self} has no billing role in epoch ${epoch}`)
  const [payoutAt, checks] = await Promise.all([auditorRegistry.payoutOfAt(self, epoch), billing.checkConfigs()])
  const payout = payoutAt === ZeroAddress ? self : payoutAt
  const rows = audit.evidence.results
  const own = await selfOwnedAgents(suite, rows.map((row) => BigInt(row.agentId)), self, payout)

  const dropped: DroppedRow[] = []
  const drop = (row: ModelAuditSellerResultV1, reason: string, code: string) => dropped.push({
    agentId: BigInt(row.agentId), serviceHash: row.serviceHash, reason, code,
  })
  const reasons: Record<string, string> = {}
  const ready: GuardedRow[] = []
  for (const row of rows) {
    const agentId = BigInt(row.agentId)
    if (own.has(agentId)) { drop(row, 'the agent is owned by this auditor or its payout address', 'self-audit'); continue }
    const readings = audit.readings?.[resultTimeKey(agentId, row.serviceHash)]
    if (!readings) { drop(row, 'no readings for this result', 'no-readings'); continue }
    const projection = projectBilling({ readings: readings.readings, billing: readings.billing, confirming: readings.confirming, checks })
    if (projection.verdict === null) { drop(row, projection.reason, 'no-billing-test'); continue }
    const round = await billing.reportRound(agentId, row.serviceHash)
    const key = await billing.reportKey(epoch, agentId, row.serviceHash, audit.modelHash, round)
    // The contract keeps one report per payout address, whichever of the operator's keys sent it.
    const previous = await billing.reportOf(key, payout)
    if (previous.verdict === projection.verdict && previous.faultFlags === projection.flags) {
      drop(row, 'already reported this round', 'already-on-chain')
      continue
    }
    reasons[resultTimeKey(agentId, row.serviceHash)] = projection.reason
    ready.push({
      agentId, serviceHash: row.serviceHash, verdict: projection.verdict, flags: projection.flags, auditedAt: rowAuditedAt(audit, row),
      candidate: {
        ...sameCheckCandidate(row, projection.verdict, projection, billingCheckFlags),
        faultFlags: projection.fault, unjudgedFlags: projection.unjudged,
      },
      // Without a same-check to decide it again, the row keeps the confirmation its preparation stored.
      ...(!input.sameCheck && row.confirmation ? { confirmation: row.confirmation } : {}),
    })
  }
  const guarded = await guardRows(audit.modelHash, ready, input)
  dropped.push(...guarded.dropped)
  const kept = input.allowFault === false
    ? guarded.kept.filter((entry) => {
      if (entry.verdict !== BILLING_VERDICT.FAULT) return true
      dropped.push({
        agentId: entry.agentId, serviceHash: entry.serviceHash,
        reason: 'a billing FAULT requires IPFS publication (--no-publish-ipfs)', code: 'unpublished-fault', held: true,
      })
      return false
    })
    : guarded.kept
  const results = sortRows(kept.map(({ agentId, serviceHash, verdict, flags }): BillingServiceResult => ({
    agentId, serviceHash, verdict: verdict as BillingServiceResult['verdict'], faultFlags: flags,
  })))
  if (results.length === 0) return { audit: null, results, reasons, dropped, reason: 'no billing result left to send' }
  return {
    audit: { ...pruneAuditToKept(audit, kept, 'billing'), results: verdictsOf(results) },
    results, reasons, dropped, reason: null,
  }
}

function verdictsOf(results: readonly BillingServiceResult[]): PreparedModelAudit['results'] {
  return results.map(({ agentId, serviceHash, verdict }) => ({ agentId, serviceHash, verdict }))
}

/** The files every publication of an audit has besides its rows': the audit's evidence document and `publication.json`. */
const PUBLICATION_OWN_FILES = 2

/**
 * `sorted` in runs of at most `max` rows whose publication has at most `maxFiles` files, as `prepareAuditPublication`
 * counts them: the audit's own two, the raw reference exchanges (in every chunk's), and each row's seller evidence (its
 * extra sets' too) and references, each file once. A row that does not fit by itself is a run of its own.
 */
function billingChunks(
  audit: PreparedModelAudit, sorted: readonly BillingServiceResult[], max: number, maxFiles: number,
): BillingServiceResult[][] {
  const directory = dirname(audit.evidencePath)
  const referencePaths = new Map(audit.references.map((entry) => [entry.reference.referenceId, resolve(entry.path)]))
  const filesOf = new Map(audit.evidence.results.map((row) => [
    resultTimeKey(BigInt(row.agentId), row.serviceHash),
    [row, row.extension, row.extension2].flatMap((set) => (set === undefined ? [] : [
      resolve(directory, set.audit.evidencePath), referencePaths.get(set.referenceId) ?? `reference ${set.referenceId}`,
    ])),
  ]))
  const shared = PUBLICATION_OWN_FILES + new Set(audit.referenceEvidence.map((entry) => resolve(entry.path))).size
  const chunks: BillingServiceResult[][] = []
  let chunk: BillingServiceResult[] = []
  let files = new Set<string>()
  for (const result of sorted) {
    const own = filesOf.get(resultTimeKey(result.agentId, result.serviceHash)) ?? []
    const grown = new Set([...files, ...own])
    if (chunk.length > 0 && (chunk.length >= max || shared + grown.size > maxFiles)) {
      chunks.push(chunk)
      chunk = []
      files = new Set(own)
    } else files = grown
    chunk.push(result)
  }
  return [...chunks, chunk]
}

/**
 * A billing audit cut to what one transaction and one publication take: at most `max` rows (`TooManyResults` above), and
 * at most `maxFiles` files when its evidence is published (`PINATA_MAX_MULTIPART_FILES`). Each chunk is an audit of its
 * own, with its own ledger key and evidence that names the chunk and lists exactly its rows, so a sent chunk never stands
 * for another. An audit that fits is returned as it is.
 */
export function splitBillingAudit(
  audit: PreparedModelAudit, results: readonly BillingServiceResult[],
  { max = BILLING_MAX_RESULTS, maxFiles = Infinity }: { max?: number; maxFiles?: number } = {},
): Array<{ audit: PreparedModelAudit; results: BillingServiceResult[] }> {
  const chunks = billingChunks(audit, sortRows(results), max, maxFiles)
  if (chunks.length <= 1) return [{ audit, results: [...results] }]
  const chunkCount = chunks.length
  const confirmations = new Map(audit.evidence.results.map((row) => [resultTimeKey(BigInt(row.agentId), row.serviceHash), row.confirmation]))
  return chunks.map((chunk, index) => {
    const tag = `billing-${index + 1}-of-${chunkCount}`
    const rows = pruneAuditToKept(audit, chunk.map(({ agentId, serviceHash }) => {
      const confirmation = confirmations.get(resultTimeKey(agentId, serviceHash))
      return { agentId, serviceHash, ...(confirmation ? { confirmation } : {}) }
    }), tag)
    const evidence = { ...rows.evidence, billingChunk: { chunk: index + 1, chunkCount } }
    return {
      audit: {
        ...withEvidenceVariant({ ...rows, evidencePath: audit.evidencePath }, evidence, tag),
        key: `${audit.key} ${tag}`,
        results: verdictsOf(chunk),
      },
      results: chunk,
    }
  })
}

/** Simulates, then sends, one billing audit with the flags `prepareBilling` decided. */
export async function sendBilling(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  audit: PreparedModelAudit
  results: readonly BillingServiceResult[]
  evidenceUri: string
}): Promise<{ transactionHash: string; blockNumber: number | null }> {
  const { audit } = input
  const billing = billingOf(input.suite)
  const submit = {
    expectedEpoch: audit.expectedEpoch,
    modelHash: audit.modelHash,
    evidenceHash: audit.evidenceHash,
    evidenceUri: input.evidenceUri,
    results: input.results,
  }
  try {
    await billing.simulateSubmit(await input.signer.getAddress(), submit)
  } catch (error) {
    throw new Error(`submitBillingAudit would revert: ${revertReason(error, (e) => billing.errorName(e))}`)
  }
  const sent = await billing.submitBillingAudit(input.signer, submit)
  return { transactionHash: sent.hash, blockNumber: sent.blockNumber }
}

/**
 * Checks right before a send: the epoch is still the current one, the role still holds, and every row still goes out as
 * it was prepared on the reports read now (`recheckRows`).
 */
export async function recheckBilling(
  suite: VerificationV2Suite, self: string, audit: PreparedModelAudit, again: RecheckInput<BillingServiceResult> & { allowFault?: boolean },
): Promise<string | null> {
  const epoch = await suite.registry.currentEpoch()
  if (epoch !== audit.expectedEpoch) return `the epoch moved on to ${epoch}`
  if (!await suite.auditorRegistry.canActAt(self, epoch, AUDITOR_ROLE.BILLING)) return 'this auditor lost its billing role'
  const rowsOf = (results: readonly BillingServiceResult[]) => results.map((result) => ({ ...result, flags: result.faultFlags }))
  return recheckRows(audit, rowsOf(again.results), async () => {
    const now = await prepareBilling({
      suite, self, audit: again.original, ...(again.allowFault === undefined ? {} : { allowFault: again.allowFault }), ...await again.guards(),
    })
    return { ...now, rows: rowsOf(now.results) }
  })
}

/** One line per check bit of the contract: its penalty, observe-only or disabled, and what raises it, for `verifier v2-status`. */
export async function describeChecks(suite: VerificationV2Suite): Promise<string[]> {
  const checks = await billingOf(suite).checkConfigs()
  return BILLING_CHECK_BITS.map((bit) => `bit ${bit} ${describeBits(1 << bit)}: ${billingCheckLabel(checks[bit])} (${BILLING_BIT_SOURCES[bit]})`)
}
