import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress, ZeroHash } from 'ethers'
import { canonicalHashBytes32, canonicalJsonStringify } from '@antseed/fingerprints'
import {
  INTEGRITY_VERDICT, VERIFIER_VERDICT, modelHash, serviceHash, type ServiceAuditedEvent, type VerificationV2Suite, type VerifierVerdict,
} from '@antseed/node/payments'
import { auditorRotationForModel } from '../audit-assignment.js'
import type { CheckReading } from '../audit-checks.js'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import { loadPlannerOtherOpinions, readModuleReports } from '../module-reports.js'
import { NODE_ERROR, UNKNOWN_AGENT } from '../own-agents.test-support.js'
import { v2BillingSource, v2ReportSource, type V2ReportSource } from '../run-chain.js'
import type { SameCheckConfirmationV1 } from '../same-check.js'
import { prepareBilling, recheckBilling } from './billing.js'
import { alreadyJudgedByOther } from '../third-opinion.js'
import { prepareKbfV2, recheckKbfV2 } from './kbf-v2.js'
import { moduleGuards } from './module-guards.js'
import type { ModuleGuards } from './v2-common.js'

const MODEL = 'example-model'
const SERVICE = serviceHash(MODEL)
const EPOCH = 12n
const AUDITORS = ['1', '2', '3'].map((digit) => getAddress('0x' + digit.repeat(40)))
/** The confirmation rotation of the model this epoch: the first that has not reported answers a waiting report. */
const [FIRST, SECOND, THIRD] = auditorRotationForModel(MODEL, { auditors: [...AUDITORS].sort(), epoch: EPOCH, availableModels: [MODEL] }) as [string, string, string]
const SELLER_OWNER = getAddress('0x' + '9'.repeat(40))
const PAYOUT = getAddress('0x' + '8'.repeat(40))
const NOW = 1_000_000

interface Chain {
  events: ServiceAuditedEvent[]
  status: Record<string, unknown>
  /** Keys without the KBF role now. */
  removed: Set<string>
  /** Payout address of a key, when it is not the key itself. */
  payouts: Map<string, string>
  /** Who owns the seller's agent, or why its read failed. */
  owner: string | Error
  /** The contract's report round of every service now. */
  round: bigint
  /** Optional `AuditorRegistrySet` swap positions emitted by KBF V2. */
  registrySwaps?: Array<{ auditorRegistry: string; blockNumber: number; logIndex: number; transactionHash: string }>
  /** Optional `AuditorRolesSet` logs emitted by the auditor registry. */
  roleEvents?: Array<{ auditor: string; roleMask: number; revocationNonce: bigint; blockNumber: number; logIndex: number; transactionHash: string }>
  reads: number
  fail: boolean
}

function chainOf(overrides: Partial<Chain> = {}): { chain: Chain; suite: VerificationV2Suite } {
  const chain: Chain = { events: [], status: {}, removed: new Set(), payouts: new Map(), owner: SELLER_OWNER, round: 0n, reads: 0, fail: false, ...overrides }
  const none = { modelHash: ZeroHash, verdict: 0, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n, diffChecks: 0 }
  const suite = {
    provider: { getBlock: async () => ({ timestamp: NOW }), getNetwork: async () => ({ chainId: 8453n }) },
    addresses: { kbfAuditsV2: '0x' + '0a'.repeat(20) },
    registry: { currentEpoch: async () => EPOCH, latestBlockNumber: async () => 100n, moduleSlotPlusOne: async () => 1 },
    firstBlockAtOrAfter: async () => 5n,
    auditorRegistry: {
      auditorsAt: async () => AUDITORS.filter((auditor) => !chain.removed.has(auditor)),
      canActAt: async (auditor: string) => !chain.removed.has(getAddress(auditor)),
      payoutOfAt: async (auditor: string) => chain.payouts.get(getAddress(auditor)) ?? auditor,
      ...(chain.roleEvents ? { queryAuditorRolesSet: async () => chain.roleEvents! } : {}),
    },
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => chain.owner),
    kbf: {
      requiredReports: async () => 2, reportRound: async () => chain.round, reportKey: async () => ZeroHash,
      reportOf: async () => 0, reportChecksOf: async () => 0, serviceStatus: async () => ({ ...none, ...chain.status }),
      queryServiceAudits: async () => { chain.reads += 1; if (chain.fail) throw new Error('rpc down'); return chain.events },
      queryModelAudits: async () => [],
      ...(chain.registrySwaps ? { queryAuditorRegistrySet: async () => chain.registrySwaps! } : {}),
    },
  } as unknown as VerificationV2Suite
  return { chain, suite }
}

let block = 10
const report = (auditor: string, verdict: VerifierVerdict, checks = verdict === VERIFIER_VERDICT.DIFF ? 1 : 0, reporter = auditor): ServiceAuditedEvent => {
  block += 1
  return {
    agentId: 7n, serviceHash: SERVICE, auditor, reporter, modelHash: modelHash(MODEL), verdict, checks, round: 0n, reports: 1, required: verdict === 1 ? 1 : 2,
    blockNumber: block, logIndex: 0, transactionHash: '0x' + block.toString(16).padStart(64, '0'),
  }
}

/** The guards `submit` builds. The first report's published evidence is not readable here. */
async function guardsOf(suite: VerificationV2Suite, auditor: string, source = v2ReportSource(suite, EPOCH)): Promise<ModuleGuards> {
  return moduleGuards({
    source, auditor, epoch: EPOCH, evidenceDir: '/nonexistent', diffHoldEpochs: 1,
    reports: await readModuleReports(source, { epoch: EPOCH, epochStartedAt: 0, now: NOW, auditor, auditedModels: [MODEL] }),
    reader: {
      modelAudits: async () => [], fetchText: async () => { throw new Error('not published') },
      reportRound: source.reportRound, blockTimestamp: async () => NOW,
    },
  })
}

type Outcome = CheckReading['outcome']
function audit(input: { kbf?: Outcome; overhead?: Outcome } = {}): PreparedModelAudit {
  const questions = input.kbf ?? 'pass'
  const row = {
    agentId: '7', peerId: '2'.repeat(40), serviceHash: SERVICE, service: MODEL, auditedAt: NOW,
    verdict: questions === 'flag' ? 'DIFF' : 'SAME',
    referenceId: 'ref', audit: { auditId: 'a', evidencePath: 'a.json', evidenceHash: ZeroHash },
  } as unknown as ModelAuditSellerResultV1
  const readings: CheckReading[] = [
    { check: 'kbf', subject: 'model', outcome: questions },
    { check: 'billing', subject: 'billing', outcome: 'pass' }, { check: 'input-overhead', subject: 'billing', outcome: input.overhead ?? 'pass' },
  ]
  const evidence = {
    version: 1, kind: 'antseed-verifier-model-audit-evidence', runId: 'run', epoch: EPOCH.toString(), model: MODEL, modelHash: modelHash(MODEL),
    part: 1, partCount: 1, references: [], results: [row], excluded: [],
  } as unknown as PreparedModelAudit['evidence']
  return {
    key: MODEL, model: MODEL, modelHash: modelHash(MODEL), expectedEpoch: EPOCH, evidence, evidenceHash: canonicalHashBytes32(evidence),
    evidencePath: '/evidence/x.evidence.json', results: [], references: [], auditEvidencePaths: [], referenceEvidence: [],
    readings: { [resultTimeKey(7n, SERVICE)]: {
      readings, questions: questions === 'flag' ? 'DIFF' : 'SAME', confirming: null, billing: { diffFindings: [], findings: [] },
    } },
  }
}

const CONFIRMATION = { auditor: FIRST, evidenceUri: 'ipfs://x', evidenceHash: ZeroHash, reportedAt: 1, firstChecks: ['kbf'], ownChecks: ['kbf'], sameCheck: 'kbf' } as SameCheckConfirmationV1

test('KBF V2: a seller another auditor judged gets no second opinion, and a waiting DIFF is answered by its confirmer alone', async () => {
  const judged = chainOf({ events: [report(FIRST, VERIFIER_VERDICT.SAME)] }).suite
  const blocked = await prepareKbfV2({ suite: judged, self: SECOND, audit: audit(), ...await guardsOf(judged, SECOND) })
  assert.deepEqual(blocked.dropped.map((row) => row.code), ['third-opinion'])
  const { suite } = chainOf({ events: [report(FIRST, VERIFIER_VERDICT.DIFF)] })
  const codes = async (auditor: string) => (
    (await prepareKbfV2({ suite, self: auditor, audit: audit({ kbf: 'flag' }), ...await guardsOf(suite, auditor) })).dropped.map((row) => [row.code, row.held === true])
  )
  assert.deepEqual(await codes(THIRD), [['third-opinion', false]], 'not its turn')
  // Its turn: the rule lets it through to the same-check, which holds it while the first evidence is unreadable.
  assert.deepEqual(await codes(SECOND), [['confirmation-hold', true]])
})

test('KBF V2: the confirmer asked for a check two auditors did not both flag is no third opinion', async () => {
  // FIRST flagged the questions and SECOND the randomness check: each waits at 1 of 2, and THIRD is asked.
  const { suite } = chainOf({ events: [report(FIRST, VERIFIER_VERDICT.DIFF, 1), report(SECOND, VERIFIER_VERDICT.DIFF, 2)] })
  const guards = await guardsOf(suite, THIRD)
  const prepared = await prepareKbfV2({ suite, self: THIRD, audit: audit({ kbf: 'flag' }), alreadyOnChain: guards.alreadyOnChain, thirdOpinion: guards.thirdOpinion })
  assert.deepEqual(prepared.results.map((row) => row.verdict), [VERIFIER_VERDICT.DIFF])
})

test('a settled confirmation is nobody\'s turn: the third-opinion rule leaves its result out', async () => {
  const { chain, suite } = chainOf({ events: [report(FIRST, VERIFIER_VERDICT.DIFF)] })
  const row = { agentId: 7n, serviceHash: SERVICE, verdict: VERIFIER_VERDICT.SAME, auditedAt: NOW }
  const opinion = async () => (await (await guardsOf(suite, SECOND)).thirdOpinion(modelHash(MODEL), [row]))[0]
  assert.equal(await opinion(), null, 'it waits for SECOND')
  // The contract moved the round on: the waiting report no longer counts, so there is nothing left to confirm.
  chain.round = 1n
  assert.match((await opinion())!, /this result is not that confirmation/)
  const prepared = await prepareKbfV2({ suite, self: SECOND, audit: audit(), ...await guardsOf(suite, SECOND) })
  assert.deepEqual([prepared.audit, prepared.dropped.map((entry) => entry.code)], [null, ['third-opinion']])
  // So is one whose DIFF is recorded with its check this epoch.
  chain.round = 0n
  chain.status = { modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.DIFF, epoch: EPOCH, diffChecks: 1 }
  assert.match((await opinion())!, /this result is not that confirmation/)
})

test('an auditor without the role leaves the turns, and its report counts for nobody', async () => {
  const waiting = chainOf({ events: [report(FIRST, VERIFIER_VERDICT.DIFF)], removed: new Set([SECOND]) }).suite
  const asked = await prepareKbfV2({ suite: waiting, self: THIRD, audit: audit({ kbf: 'flag' }), ...await guardsOf(waiting, THIRD) })
  assert.deepEqual(asked.dropped.map((row) => row.code), ['confirmation-hold'], 'THIRD is the confirmer')
  const { suite } = chainOf({ events: [report(FIRST, VERIFIER_VERDICT.SAME)], removed: new Set([FIRST]) })
  const free = await prepareKbfV2({ suite, self: THIRD, audit: audit(), ...await guardsOf(suite, THIRD) })
  assert.deepEqual(free.results.map((row) => row.verdict), [VERIFIER_VERDICT.SAME], 'a removed auditor gave no opinion')
})

test('two keys with one payout: the sibling never confirms the operator\'s own DIFF, and another operator does', async () => {
  const { suite } = chainOf({
    events: [report(FIRST, VERIFIER_VERDICT.DIFF, 1, PAYOUT)], payouts: new Map([[FIRST, PAYOUT], [SECOND, PAYOUT]]),
  })
  const reportsFor = (auditor: string) => readModuleReports(v2ReportSource(suite, EPOCH), { epoch: EPOCH, epochStartedAt: 0, now: NOW, auditor, auditedModels: [MODEL] })
  // SECOND is next in the rotation, but it is the same operator: THIRD is asked at once.
  assert.deepEqual((await reportsFor(SECOND)).pending.map((entry) => [entry.confirmer, entry.mine]), [[THIRD, false]])
  assert.deepEqual((await reportsFor(THIRD)).pending.map((entry) => [entry.reporters, entry.mine]), [[[PAYOUT], true]])
  // The same DIFF from SECOND is the operator's report again: detected as on chain, never sent as a confirmation.
  const sibling = await prepareKbfV2({ suite, self: SECOND, audit: audit({ kbf: 'flag' }), ...await guardsOf(suite, SECOND) })
  assert.deepEqual([sibling.audit, sibling.dropped.map((row) => row.code)], [null, ['already-on-chain']])
  const other = await prepareKbfV2({ suite, self: THIRD, audit: audit({ kbf: 'flag' }), ...await guardsOf(suite, THIRD) })
  assert.deepEqual(other.dropped.map((row) => row.code), ['confirmation-hold'], 'the confirmer reaches the same-check')
})

test('a result that waits in the auditor channel is left out as such, and stays unsent', async () => {
  const kbf = chainOf().suite
  const billing = billingChainOf().suite
  /** Like `withChannelReports`: the waiting report is no event of the chain. */
  const guards = (suite: VerificationV2Suite, source: V2ReportSource, checkFlags: number) => {
    const { checks: _, ...waiting } = report(FIRST, VERIFIER_VERDICT.DIFF)
    return guardsOf(suite, FIRST, { ...source, queryServiceAudits: async () => [{ ...waiting, round: 0, checkFlags, blockNumber: 1_000_000_000_050 }] })
  }
  for (const { audit: sent, dropped } of [
    await prepareKbfV2({ suite: kbf, self: FIRST, audit: audit({ kbf: 'flag' }), ...await guards(kbf, v2ReportSource(kbf, EPOCH), 1) }),
    await prepareBilling({ suite: billing, self: FIRST, audit: audit({ overhead: 'flag' }), ...await guards(billing, v2BillingSource(billing, EPOCH)!, 1) }),
  ]) {
    assert.equal(sent, null)
    assert.deepEqual(dropped.map((row) => [row.code, row.held]), [['in-channel', true]])
    assert.match(dropped[0]!.reason, /waits in the auditor channel.*not on chain yet/)
  }
})

test('a waiting DIFF on an operator\'s own seller is never given to one of its keys: the contract would leave the result out', async () => {
  const sibling = getAddress('0x' + '7'.repeat(40))
  const payouts = new Map([[SECOND, PAYOUT], [sibling, PAYOUT]])
  const confirmerFor = async (owner: string) => {
    const { suite } = chainOf({ events: [report(FIRST, VERIFIER_VERDICT.DIFF)], payouts, owner })
    const { pending } = await readModuleReports(v2ReportSource(suite, EPOCH), { epoch: EPOCH, epochStartedAt: 0, now: NOW, auditor: SECOND, auditedModels: [MODEL] })
    return pending.map((entry) => [entry.confirmer, entry.mine])
  }
  assert.deepEqual(await confirmerFor(SELLER_OWNER), [[SECOND, true]])
  for (const owner of [SECOND, PAYOUT, sibling]) assert.deepEqual(await confirmerFor(owner), [[THIRD, false]], `owned by ${owner}`)
})

test('an owner read that fails between planning and submit gives the turn to nobody else; an unknown agent keeps the rotation', async () => {
  // SECOND is next in the rotation, but the seller is its operator's: the plan gives the confirmation to THIRD.
  const { chain, suite } = chainOf({ events: [report(FIRST, VERIFIER_VERDICT.DIFF)], payouts: new Map([[SECOND, PAYOUT]]), owner: PAYOUT })
  const turnsFor = async (auditor: string) => (
    (await readModuleReports(v2ReportSource(suite, EPOCH), { epoch: EPOCH, epochStartedAt: 0, now: NOW, auditor, auditedModels: [MODEL] }))
      .pending.map((entry) => [entry.confirmer, entry.mine])
  )
  const submitted = async () => (await prepareKbfV2({ suite, self: THIRD, audit: audit({ kbf: 'flag' }), ...await guardsOf(suite, THIRD) })).dropped.map((row) => row.code)
  assert.deepEqual(await turnsFor(THIRD), [[THIRD, true]])
  for (const failure of [new Error('request timeout'), NODE_ERROR]) {
    chain.owner = failure
    await assert.rejects(submitted(), /could not read who owns agent 7: /)
    await assert.rejects(turnsFor(SECOND), /could not read who owns agent 7: /)
  }
  chain.owner = PAYOUT
  assert.deepEqual(await submitted(), ['confirmation-hold'], 'the next submit reads again: still THIRD\'s turn, up to the same-check')
  // The registry answered that the agent does not exist: it is nobody's own, so the rotation stays as it is.
  chain.owner = UNKNOWN_AGENT
  assert.deepEqual(await turnsFor(SECOND), [[SECOND, true]])
})

test('two keys with one payout that both reported a DIFF still leave it waiting at 1 of 2', async () => {
  const { suite } = chainOf({
    events: [report(FIRST, VERIFIER_VERDICT.DIFF, 1, PAYOUT), report(SECOND, VERIFIER_VERDICT.DIFF, 1, PAYOUT)],
    payouts: new Map([[FIRST, PAYOUT], [SECOND, PAYOUT]]),
  })
  const { pending } = await readModuleReports(v2ReportSource(suite, EPOCH), { epoch: EPOCH, epochStartedAt: 0, now: NOW, auditor: THIRD, auditedModels: [MODEL] })
  assert.deepEqual(pending.map((entry) => [entry.waiting, entry.mine]), [[[{ verdict: 'DIFF', reports: 1, required: 2 }], true]])
})

test('a recent DIFF holds a KBF V2 result that could clear it, never another DIFF', async () => {
  const { suite } = chainOf({ status: { modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.DIFF, epoch: EPOCH - 1n, diffChecks: 1, updatedAt: 1n } })
  const guards = await guardsOf(suite, FIRST)
  const same = await prepareKbfV2({ suite, self: FIRST, audit: audit(), ...guards })
  assert.deepEqual(same.dropped.map((row) => row.code), ['diff-hold'])
  assert.match(same.dropped[0]!.reason, /stands until epoch 13/)
  const diff = await prepareKbfV2({ suite, self: FIRST, audit: audit({ kbf: 'flag' }), ...guards })
  assert.deepEqual(diff.results.map((row) => row.verdict), [VERIFIER_VERDICT.DIFF])
})

test('the waiting DIFF a sent row answers is stored in its evidence, and the evidence hash covers it', async () => {
  const { suite } = chainOf()
  const sameCheck = async () => [{ kind: 'send' as const, confirmation: CONFIRMATION }]
  const original = audit({ kbf: 'flag' })
  const prepared = await prepareKbfV2({ suite, self: FIRST, audit: original, sameCheck })
  assert.deepEqual(prepared.audit!.evidence.results[0]!.confirmation, CONFIRMATION)
  assert.equal(prepared.audit!.evidenceHash, canonicalHashBytes32(prepared.audit!.evidence))
  assert.notEqual(prepared.audit!.evidenceHash, original.evidenceHash)
  assert.equal(canonicalJsonStringify(original.evidence).includes('confirmation'), false, 'the prepared audit itself is left as it was')
  // With nothing to attach, the evidence stays the prepared one.
  const plain = audit()
  assert.equal((await prepareKbfV2({ suite, self: FIRST, audit: plain, sameCheck: async () => [null] })).audit!.evidenceHash, plain.evidenceHash)
})

test('the last read before a send reads the reports again and holds a row that changed since', async () => {
  const { chain, suite } = chainOf()
  const original = audit()
  const prepared = await prepareKbfV2({ suite, self: SECOND, audit: original, ...await guardsOf(suite, SECOND) })
  const recheck = () => recheckKbfV2(suite, SECOND, prepared.audit!, { original, results: prepared.results, guards: () => guardsOf(suite, SECOND) })
  const reads = chain.reads
  assert.equal(await recheck(), null)
  assert.equal(chain.reads, reads + 1, 'the chain is read again')

  // Another auditor judged the seller meanwhile.
  chain.events = [report(FIRST, VERIFIER_VERDICT.SAME)]
  assert.match((await recheck())!, /^1 of its 1 result\(s\) changed since it was prepared \(agent 7: already judged this epoch/)
  // This auditor's own transaction of an earlier attempt, or its sibling key's, was mined meanwhile.
  chain.events = [report(SECOND, VERIFIER_VERDICT.SAME)]
  assert.match((await recheck())!, /already recorded on chain/)
  chain.payouts = new Map([[FIRST, PAYOUT], [SECOND, PAYOUT]])
  chain.events = [report(FIRST, VERIFIER_VERDICT.SAME, 0, PAYOUT)]
  assert.match((await recheck())!, /already recorded on chain/)
  chain.payouts = new Map()
  // A waiting DIFF appeared: the prepared SAME is not its confirmation as it stands.
  chain.events = [report(FIRST, VERIFIER_VERDICT.DIFF)]
  assert.match((await recheck())!, /could not be read from its published evidence/)
  // The role is gone, or a read failed: never sent.
  chain.removed = new Set([SECOND])
  assert.match((await recheck())!, /lost its KBF role/)
  chain.removed = new Set()
  chain.fail = true
  await assert.rejects(recheck(), /could not re-read this epoch's reports right before sending \(rpc down\)/)
})

test('the last read before a send holds a row whose answered DIFF is another one now', async () => {
  const { suite } = chainOf()
  const original = audit({ kbf: 'flag' })
  const answering = (confirmation: SameCheckConfirmationV1): ModuleGuards => ({
    alreadyOnChain: async (_model, rows) => rows.map(() => false), diffHold: async (_model, rows) => rows.map(() => null), thirdOpinion: async (_model, rows) => rows.map(() => null),
    sameCheck: async () => [{ kind: 'send', confirmation }],
  })
  const prepared = await prepareKbfV2({ suite, self: FIRST, audit: original, ...answering(CONFIRMATION) })
  const recheck = (confirmation: SameCheckConfirmationV1) => recheckKbfV2(suite, FIRST, prepared.audit!, { original, results: prepared.results, guards: async () => answering(confirmation) })
  assert.equal(await recheck(CONFIRMATION), null)
  assert.match((await recheck({ ...CONFIRMATION, reportedAt: 2 }))!, /the waiting DIFF it answers changed/)
})

/** `chainOf` with the billing audits: `chain.events` are their reports, `checks` the FAULT's bits. */
function billingChainOf(overrides: Partial<Chain> = {}): { chain: Chain; suite: VerificationV2Suite } {
  const { chain, suite } = chainOf(overrides)
  const none = { modelHash: ZeroHash, verdict: 0, epoch: 0n, updatedAt: 0n, faultFlags: 0, observedFlags: 0 }
  const billing = {
    checkConfigs: async () => [1_000, 5_000, 5_000, 0, 5_000].map((penaltyBps, bit) => ({ enabled: true, penaltyBps, requiredReports: bit === 4 ? 1 : 2 })),
    observeChecks: async () => 1 << 3, latestBlockNumber: async () => 100n,
    reportRound: async () => chain.round, reportKey: async () => ZeroHash, reportOf: async () => ({ verdict: 0, faultFlags: 0 }),
    serviceStatus: async () => ({ ...none, ...chain.status }),
    queryServiceIntegrityAudits: async () => chain.events.map(({ checks, ...event }) => ({ ...event, faultFlags: checks })),
    queryIntegrityModelAudits: async () => chain.events.map((event) => ({
      auditor: event.auditor, modelHash: event.modelHash, transactionHash: event.transactionHash, blockNumber: event.blockNumber, logIndex: event.logIndex + 1,
      epoch: EPOCH, evidenceHash: ZeroHash, evidenceUri: 'ipfs://example', resultCount: 1,
    })),
  }
  return { chain, suite: { ...suite, integrity: billing, addresses: { ...suite.addresses, integrityAudits: '0x' + '0b'.repeat(20) } } as unknown as VerificationV2Suite }
}
const billingGuards = (suite: VerificationV2Suite, auditor: string) => guardsOf(suite, auditor, v2BillingSource(suite, EPOCH)!)

test('billing: a waiting FAULT is answered by its confirmer alone, and counts payout addresses', async () => {
  const codes = async (suite: VerificationV2Suite, auditor: string) => (
    (await prepareBilling({ suite, self: auditor, audit: audit({ overhead: 'flag' }), ...await billingGuards(suite, auditor) })).dropped.map((row) => row.code)
  )
  const { suite } = billingChainOf({ events: [report(FIRST, INTEGRITY_VERDICT.FAULT)] })
  assert.deepEqual(await codes(suite, THIRD), ['third-opinion'], 'not its turn')
  assert.deepEqual(await codes(suite, SECOND), ['confirmation-hold'], 'its turn: the same-check decides')
  // Two keys with one payout: the sibling's FAULT is the operator's own report again, and THIRD is the confirmer.
  const shared = billingChainOf({ events: [report(FIRST, INTEGRITY_VERDICT.FAULT, 1, PAYOUT)], payouts: new Map([[FIRST, PAYOUT], [SECOND, PAYOUT]]) }).suite
  assert.deepEqual([await codes(shared, SECOND), await codes(shared, THIRD)], [['already-on-chain'], ['confirmation-hold']])
})

test('billing: a recent FAULT holds nothing back, since only KBF V2 has a DIFF hold', async () => {
  const { suite } = billingChainOf({ status: { modelHash: modelHash(MODEL), verdict: INTEGRITY_VERDICT.FAULT, epoch: EPOCH - 1n, faultFlags: 1, updatedAt: 1n } })
  const guards = await billingGuards(suite, FIRST)
  assert.equal(guards.diffHold, undefined)
  const prepared = await prepareBilling({ suite, self: FIRST, audit: audit(), ...guards })
  assert.deepEqual(prepared.results.map((row) => row.verdict), [INTEGRITY_VERDICT.CLEAN])
})

test('billing: a CLEAN that is 1 of 2 while a FAULT is live is completed by the auditor whose turn it is, and by nobody else', async () => {
  const lastFault = { modelHash: modelHash(MODEL), verdict: INTEGRITY_VERDICT.FAULT, epoch: EPOCH - 1n, faultFlags: 1, updatedAt: 1n }
  const waiting = { ...report(FIRST, INTEGRITY_VERDICT.CLEAN), required: 2 }
  const { chain, suite } = billingChainOf({ events: [waiting], status: lastFault })
  const original = audit()
  const prepare = async (auditor: string, by = original) => prepareBilling({ suite, self: auditor, audit: by, ...await billingGuards(suite, auditor) })
  const codes = async (auditor: string) => (await prepare(auditor)).dropped.map((row) => row.code)

  const prepared = await prepare(SECOND)
  assert.deepEqual([prepared.results.map((row) => row.verdict), prepared.dropped], [[INTEGRITY_VERDICT.CLEAN], []], 'its turn')
  assert.deepEqual(await codes(THIRD), ['third-opinion'], 'not its turn')
  assert.deepEqual(await codes(FIRST), ['already-on-chain'], 'its own report')
  const recheck = () => recheckBilling(suite, SECOND, prepared.audit!, { original, results: prepared.results, guards: () => billingGuards(suite, SECOND) })
  assert.equal(await recheck(), null)

  // Another auditor completed it meanwhile: the contract recorded the CLEAN and moved the round on.
  chain.events = [waiting, { ...report(THIRD, INTEGRITY_VERDICT.CLEAN), reports: 2, required: 2 }]
  chain.round = 1n
  chain.status = { ...lastFault, verdict: INTEGRITY_VERDICT.CLEAN, epoch: EPOCH, faultFlags: 0 }
  assert.match((await recheck())!, /never a third/)
  // The owner cleared the FAULT: the CLEAN waits for nothing any more.
  chain.events = [waiting]
  assert.match((await recheck())!, /not this auditor's turn/)
  // A CLEAN that counted at once is settled, whoever is asked for something else.
  chain.round = 0n
  chain.events = [report(FIRST, INTEGRITY_VERDICT.CLEAN)]
  assert.deepEqual(await codes(SECOND), ['third-opinion'])
})

test('billing: the last read before a send holds a row another auditor answered meanwhile', async () => {
  const { chain, suite } = billingChainOf()
  const original = audit()
  const prepared = await prepareBilling({ suite, self: SECOND, audit: original, ...await billingGuards(suite, SECOND) })
  const recheck = () => recheckBilling(suite, SECOND, prepared.audit!, { original, results: prepared.results, guards: () => billingGuards(suite, SECOND) })
  assert.equal(await recheck(), null)
  chain.events = [report(FIRST, INTEGRITY_VERDICT.CLEAN)]
  assert.match((await recheck())!, /already judged this epoch/)
})

test('an UNDETERMINED-only waiting turn never bypasses the prior-SAME third-opinion guard', async () => {
  // FIRST reported UNDETERMINED (needs 2, waitingChecks = 0) and SECOND recorded SAME in the same round.
  // THIRD is assigned to confirm the UNDETERMINED entry, but must still be blocked by third-opinion because
  // another auditor already recorded a SAME this epoch and no DIFF check bits are pending.
  const { suite } = chainOf({
    events: [
      { ...report(FIRST, VERIFIER_VERDICT.UNDETERMINED, 0), required: 2 },
      report(SECOND, VERIFIER_VERDICT.SAME, 0),
    ],
  })
  const reports = await readModuleReports(v2ReportSource(suite, EPOCH), { epoch: EPOCH, epochStartedAt: 0, now: NOW, auditor: THIRD, auditedModels: [MODEL] })
  assert.equal(reports.pending.length, 1)
  assert.equal(reports.pending[0]!.mine, true)
  assert.equal(reports.pending[0]!.waitingChecks, 0)
  const guards = await guardsOf(suite, THIRD)
  const prepared = await prepareKbfV2({ suite, self: THIRD, audit: audit(), ...guards })
  assert.deepEqual([prepared.audit, prepared.dropped.map((row) => row.code)], [null, ['third-opinion']])
})

test('a lone pre-swap waiting DIFF does not block a fresh first report after an auditor-registry swap, while a settled pre-swap SAME still stands', async () => {
  const preSwapDiff = report(FIRST, VERIFIER_VERDICT.DIFF)
  const swapEvent = {
    auditorRegistry: getAddress('0x' + '77'.repeat(20)),
    blockNumber: preSwapDiff.blockNumber + 1,
    logIndex: 0,
    transactionHash: '0x' + 'ee'.repeat(32),
  }
  // FIRST remains approved on the new registry, and the contract advanced reportRound to 1 on the swap.
  const { suite: diffSwapped } = chainOf({
    events: [preSwapDiff],
    round: 1n,
    registrySwaps: [swapEvent],
  })
  const guardsAfterSwap = await guardsOf(diffSwapped, SECOND)
  const freshReport = await prepareKbfV2({ suite: diffSwapped, self: SECOND, audit: audit(), ...guardsAfterSwap })
  assert.deepEqual(freshReport.dropped, [], 'pre-swap unconfirmed DIFF is retired after registry swap')
  assert.deepEqual(freshReport.results.map((row) => row.verdict), [VERIFIER_VERDICT.SAME])

  // Contrast: a SAME recorded before the swap already reached quorum (reports: 1 >= required: 1) and still stands.
  const preSwapSame = report(FIRST, VERIFIER_VERDICT.SAME)
  const sameSwapEvent = {
    auditorRegistry: getAddress('0x' + '77'.repeat(20)),
    blockNumber: preSwapSame.blockNumber + 1,
    logIndex: 0,
    transactionHash: '0x' + 'ef'.repeat(32),
  }
  const { suite: sameSwapped } = chainOf({
    events: [preSwapSame],
    round: 1n,
    registrySwaps: [sameSwapEvent],
  })
  const blockedSame = await prepareKbfV2({ suite: sameSwapped, self: SECOND, audit: audit(), ...await guardsOf(sameSwapped, SECOND) })
  assert.deepEqual([blockedSame.audit, blockedSame.dropped.map((row) => row.code)], [null, ['third-opinion']])
})

test('after an auditor-registry swap where the old signer is absent from the new registry, a settled recorded SAME still blocks re-audits in both planner and submit while a pre-swap waiting DIFF is retired', async () => {
  const preSwapSame = report(FIRST, VERIFIER_VERDICT.SAME)
  const swapEvent = {
    auditorRegistry: getAddress('0x' + '77'.repeat(20)),
    blockNumber: preSwapSame.blockNumber + 1,
    logIndex: 0,
    transactionHash: '0x' + 'fa'.repeat(32),
  }
  // FIRST is absent on the replacement registry (`removed: new Set([FIRST])`), but its SAME is still recorded on-chain for EPOCH.
  const { suite: settledSuite } = chainOf({
    events: [preSwapSame],
    removed: new Set([FIRST]),
    status: { modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.SAME, epoch: EPOCH, validUntilEpoch: EPOCH + 2n, updatedAt: 100n, diffChecks: 0 },
    round: 1n,
    registrySwaps: [swapEvent],
  })
  const plannerOpinions = await loadPlannerOtherOpinions({
    reader: v2ReportSource(settledSuite, EPOCH),
    epoch: EPOCH,
    epochStartedAt: 0,
    me: SECOND,
  })
  assert.match(alreadyJudgedByOther(plannerOpinions, 7n, [MODEL], MODEL) ?? '', /already judged this epoch/)

  const blockedSubmit = await prepareKbfV2({ suite: settledSuite, self: SECOND, audit: audit(), ...await guardsOf(settledSuite, SECOND) })
  assert.deepEqual([blockedSubmit.audit, blockedSubmit.dropped.map((row) => row.code)], [null, ['third-opinion']])

  // Contrast: a waiting DIFF (1/2) reported by FIRST before the swap (not recorded on-chain) is retired in both planner and submit.
  const preSwapDiff = report(FIRST, VERIFIER_VERDICT.DIFF)
  const diffSwapEvent = {
    auditorRegistry: getAddress('0x' + '77'.repeat(20)),
    blockNumber: preSwapDiff.blockNumber + 1,
    logIndex: 0,
    transactionHash: '0x' + 'fb'.repeat(32),
  }
  const { suite: waitingSuite } = chainOf({
    events: [preSwapDiff],
    removed: new Set([FIRST]),
    round: 1n,
    registrySwaps: [diffSwapEvent],
  })
  const waitingOpinions = await loadPlannerOtherOpinions({
    reader: v2ReportSource(waitingSuite, EPOCH),
    epoch: EPOCH,
    epochStartedAt: 0,
    me: SECOND,
  })
  assert.equal(alreadyJudgedByOther(waitingOpinions, 7n, [MODEL], MODEL), null)
  const freshSubmit = await prepareKbfV2({ suite: waitingSuite, self: SECOND, audit: audit(), ...await guardsOf(waitingSuite, SECOND) })
  assert.deepEqual(freshSubmit.dropped, [])
  assert.deepEqual(freshSubmit.results.map((row) => row.verdict), [VERIFIER_VERDICT.SAME])
})

test('a role revocation of an unrelated auditor retires an approved auditor\'s waiting DIFF in planner, pending confirmations, and submit', async () => {
  const waitingDiff = report(FIRST, VERIFIER_VERDICT.DIFF)
  const unrelatedRevocation = {
    auditor: THIRD,
    roleMask: 0,
    revocationNonce: 1n,
    blockNumber: waitingDiff.blockNumber + 1,
    logIndex: 0,
    transactionHash: '0x' + 'fc'.repeat(32),
  }
  // FIRST still holds ROLE_KBF; THIRD lost its role, bumping revocationNonce and invalidating open rounds.
  const { suite } = chainOf({
    events: [waitingDiff],
    removed: new Set([THIRD]),
    round: 1n,
    roleEvents: [unrelatedRevocation],
  })
  const source = v2ReportSource(suite, EPOCH)
  const reports = await readModuleReports(source, { epoch: EPOCH, epochStartedAt: 0, now: NOW, auditor: SECOND, auditedModels: [MODEL] })
  assert.deepEqual(reports.pending, [], 'pre-revocation waiting DIFF has no confirmation turn in the new round')

  const plannerOpinions = await loadPlannerOtherOpinions({
    reader: source,
    epoch: EPOCH,
    epochStartedAt: 0,
    me: SECOND,
  })
  assert.equal(alreadyJudgedByOther(plannerOpinions, 7n, [MODEL], MODEL), null, 'planner treats the seller as unjudged in the new round')

  const freshSubmit = await prepareKbfV2({ suite, self: SECOND, audit: audit(), ...await guardsOf(suite, SECOND) })
  assert.deepEqual(freshSubmit.dropped, [], 'submit accepts a fresh audit in the new round')
  assert.deepEqual(freshSubmit.results.map((row) => row.verdict), [VERIFIER_VERDICT.SAME])
})

test('a confirmation whose waiting DIFF was retired never goes out as a first look', async () => {
  const waiting = report(FIRST, VERIFIER_VERDICT.DIFF)
  // Made to repeat FIRST's questions, which passed here; the randomness check flagged by itself. A confirmation keeps only
  // the checks it repeats, so this projects to SAME, which as a first look it would not be.
  const confirmation = audit()
  const [row] = confirmation.evidence.results
  row!.confirming = { checks: ['kbf'], reportedAt: 1 }
  const read = confirmation.readings![resultTimeKey(7n, SERVICE)]!
  read.confirming = ['kbf']
  read.readings.push({ check: 'flips', subject: 'model', outcome: 'flag' })
  const at = { blockNumber: waiting.blockNumber + 1, logIndex: 0, transactionHash: '0x' + 'ab'.repeat(32) }
  const retired = {
    'the registry was swapped': { events: [waiting], round: 1n, registrySwaps: [{ auditorRegistry: getAddress('0x' + '77'.repeat(20)), ...at }] },
    'its auditor was revoked': { events: [waiting], round: 1n, removed: new Set([FIRST]), roleEvents: [{ auditor: FIRST, roleMask: 0, revocationNonce: 1n, ...at }] },
    'only the round moved on': { events: [waiting], round: 1n },
  }
  for (const [name, chain] of Object.entries(retired)) {
    const { suite } = chainOf(chain)
    const { sameCheck } = await guardsOf(suite, SECOND)
    const prepared = await prepareKbfV2({ suite, self: SECOND, audit: confirmation, sameCheck })
    assert.deepEqual([prepared.audit, prepared.dropped.map((entry) => entry.code)], [null, ['confirms-another-report']], name)
    // A real first look of the same seller still goes out.
    const first = await prepareKbfV2({ suite, self: SECOND, audit: audit(), sameCheck })
    assert.deepEqual(first.results.map((result) => result.verdict), [VERIFIER_VERDICT.SAME], name)
  }
})

test('a revoked auditor\'s SAME that a DIFF replaced on chain is no opinion any more, so the other check gets its confirmer', async () => {
  const { suite } = chainOf({
    events: [report(FIRST, VERIFIER_VERDICT.SAME), report(SECOND, VERIFIER_VERDICT.DIFF, 2)],
    removed: new Set([FIRST]),
    status: { modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.DIFF, epoch: EPOCH, validUntilEpoch: EPOCH + 2n, updatedAt: 100n, diffChecks: 1 },
  })
  const reports = await readModuleReports(v2ReportSource(suite, EPOCH), { epoch: EPOCH, epochStartedAt: 0, now: NOW, auditor: THIRD, auditedModels: [MODEL] })
  assert.deepEqual(reports.opinionEvents!.map((event) => event.auditor), [SECOND])
  assert.deepEqual(reports.pending.map((entry) => entry.mine), [true])
})

test('the planner counts one opinion per payout like submit, and never pays for a seller a sibling key judged', async () => {
  const payouts = new Map([[FIRST, PAYOUT], [SECOND, PAYOUT]])
  const same = report(FIRST, VERIFIER_VERDICT.SAME, 0, PAYOUT)
  const judged = async (events: ServiceAuditedEvent[], me: string) => {
    const { suite } = chainOf({ events, payouts })
    const opinions = await loadPlannerOtherOpinions({ reader: v2ReportSource(suite, EPOCH), epoch: EPOCH, epochStartedAt: 0, me })
    const submit = await prepareKbfV2({ suite, self: me, audit: audit(), ...await guardsOf(suite, me) })
    return { planner: alreadyJudgedByOther(opinions, 7n, [MODEL], MODEL), submit: submit.dropped.map((row) => row.code) }
  }
  // The sibling's UNDETERMINED took the place of the SAME on the contract, so nobody has judged the seller.
  const replaced = { ...report(SECOND, VERIFIER_VERDICT.UNDETERMINED, 0, PAYOUT), blockNumber: same.blockNumber + 1 }
  assert.deepEqual(await judged([same, replaced], THIRD), { planner: null, submit: [] })
  // The other way round the SAME stands.
  const standing = await judged([{ ...replaced, blockNumber: same.blockNumber - 1 }, same], THIRD)
  assert.match(standing.planner ?? '', /already judged this epoch/)
  assert.deepEqual(standing.submit, ['third-opinion'])
  // For the sibling itself the operator's SAME is no reason to audit again: submit would not send it.
  const sibling = await judged([same], SECOND)
  assert.match(sibling.planner ?? '', /already judged this epoch/)
  assert.deepEqual(sibling.submit, ['already-on-chain'])
})
