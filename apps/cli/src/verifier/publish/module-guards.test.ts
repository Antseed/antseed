import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress, ZeroHash } from 'ethers'
import { canonicalHashBytes32, canonicalJsonStringify } from '@antseed/fingerprints'
import {
  AUDITOR_ROLE, BILLING_CHECK, BILLING_VERDICT, KBF_V2_VERDICT, billingFlag, modelHash, serviceHash,
  type KbfV2ServiceAuditedEvent, type ServiceBillingAuditedEvent, type V2ModelAuditedEvent, type VerificationV2Suite,
} from '@antseed/node/payments'
import { auditorRotationForModel } from '../audit-assignment.js'
import type { CheckReading } from '../audit-checks.js'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import { readModuleReports } from '../module-reports.js'
import { v2ReportSources } from '../run-chain.js'
import type { SameCheckConfirmationV1 } from '../same-check.js'
import { prepareBilling, recheckBilling } from './billing.js'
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
const PRICE = billingFlag(BILLING_CHECK.EXCESSIVE_PRICE)
const INPUT = billingFlag(BILLING_CHECK.INPUT_OVERBILL)
const NOW = 1_000_000

interface Chain {
  kbf: KbfV2ServiceAuditedEvent[]
  billing: ServiceBillingAuditedEvent[]
  kbfStatus: Record<string, unknown>
  roles: Map<string, number>
  kbfReads: number
  billingReads: number
  fail: boolean
}

function chainOf(overrides: Partial<Chain> = {}): { chain: Chain; suite: VerificationV2Suite } {
  const chain: Chain = { kbf: [], billing: [], kbfStatus: {}, roles: new Map(), kbfReads: 0, billingReads: 0, fail: false, ...overrides }
  const can = (auditor: string, role: number) => ((chain.roles.get(auditor) ?? (AUDITOR_ROLE.KBF | AUDITOR_ROLE.BILLING)) & role) === role
  const none = { modelHash: ZeroHash, verdict: 0, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n, diffChecks: 0, penaltyBps: 0, faultFlags: 0, observedFlags: 0 }
  const suite = {
    provider: { getBlock: async () => ({ timestamp: NOW }), getNetwork: async () => ({ chainId: 8453n }) },
    addresses: { kbfAuditsV2: '0x' + '0a'.repeat(20), billingAudits: '0x' + '0b'.repeat(20) },
    registry: { currentEpoch: async () => EPOCH, isAuditWindowOpen: async () => true },
    boundaries: { firstBlockAtOrAfter: async () => 5n, latestBlockNumber: async () => 100n },
    auditorRegistry: {
      rosterAt: async () => AUDITORS, canActAt: async (auditor: string, _epoch: bigint, role: number) => can(auditor, role), payoutOfAt: async (auditor: string) => auditor,
    },
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => SELLER_OWNER),
    kbf: {
      enabledChecks: async () => 0b11, requiredReports: async () => 2, reportRound: async () => 0n, reportKey: async () => ZeroHash,
      reportOf: async () => 0, reportChecksOf: async () => 0, serviceStatus: async () => ({ ...none, ...chain.kbfStatus }),
      queryServiceAudits: async () => { chain.kbfReads += 1; if (chain.fail) throw new Error('rpc down'); return chain.kbf },
      queryModelAudits: async () => [],
    },
    billing: {
      checkConfigs: async () => [1_000, 5_000, 5_000, 0, 5_000, 5_000].map((penaltyBps) => ({ enabled: true, penaltyBps })),
      observeChecks: async () => billingFlag(BILLING_CHECK.CLAIM_OVERCHARGE), requiredFaultReports: async () => 2,
      liveBillingVerdict: async () => 0, reportRoundAt: async () => 0n, reportKey: async () => ZeroHash,
      reportOf: async () => ({ verdict: 0, faultFlags: 0 }), serviceStatus: async () => none,
      queryServiceBillingAudits: async () => { chain.billingReads += 1; if (chain.fail) throw new Error('rpc down'); return chain.billing },
      queryBillingModelAudits: async () => chain.billing.map((event): V2ModelAuditedEvent => ({
        modelHash: event.modelHash, auditor: event.auditor, epoch: EPOCH, evidenceHash: ZeroHash, evidenceUri: '', resultCount: 1,
        blockNumber: event.blockNumber, logIndex: event.logIndex + 1, transactionHash: event.transactionHash,
      })),
    },
  } as unknown as VerificationV2Suite
  return { chain, suite }
}

let block = 10
const event = (auditor: string, verdict: number) => {
  block += 1
  return {
    agentId: 7n, serviceHash: SERVICE, auditor, modelHash: modelHash(MODEL), round: 0n, reports: 1, required: verdict === 1 ? 1 : 2,
    blockNumber: block, logIndex: 0, transactionHash: '0x' + block.toString(16).padStart(64, '0'),
  }
}
const kbf = (auditor: string, verdict: number, checks = verdict === KBF_V2_VERDICT.DIFF ? 1 : 0) => ({ ...event(auditor, verdict), verdict, checks }) as KbfV2ServiceAuditedEvent
const bill = (auditor: string, verdict: number, faultFlags = 0) => ({ ...event(auditor, verdict), verdict, faultFlags }) as ServiceBillingAuditedEvent

/** The guards `submit` builds for one contract. The first report's published evidence is not readable here. */
async function guardsOf(suite: VerificationV2Suite, label: 'KBF V2' | 'billing', auditor: string): Promise<ModuleGuards> {
  const source = v2ReportSources(suite, EPOCH).find((entry) => entry.label === label)!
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
function audit(input: { kbf?: Outcome; billing?: Outcome; overhead?: Outcome; price?: boolean; priceAlone?: boolean; confirming?: boolean }): PreparedModelAudit {
  const questions = input.kbf ?? 'pass'
  const row = {
    agentId: '7', peerId: '2'.repeat(40), serviceHash: SERVICE, service: MODEL, auditedAt: NOW,
    ...(input.confirming ? { confirming: { checks: ['kbf'] } } : {}),
  } as unknown as ModelAuditSellerResultV1
  const readings: CheckReading[] = [
    { check: 'kbf', subject: 'model', outcome: questions },
    { check: 'billing', subject: 'billing', outcome: input.billing ?? 'pass' },
    { check: 'input-overhead', subject: 'billing', outcome: input.overhead ?? 'pass' },
  ]
  const evidence = {
    version: 1, kind: 'antseed-verifier-model-audit-evidence', runId: 'run', epoch: EPOCH.toString(), model: MODEL, modelHash: modelHash(MODEL),
    part: 1, partCount: 1, references: [], results: input.priceAlone ? [] : [row], excluded: [],
    ...(input.price || input.priceAlone ? { excessivePrice: [{ agentId: '7', serviceHash: SERVICE, outcome: 'flag', reason: 'flag', epoch: EPOCH.toString(), model: MODEL }] } : {}),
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
  const judged = chainOf({ kbf: [kbf(FIRST, KBF_V2_VERDICT.SAME)] }).suite
  const blocked = await prepareKbfV2({ suite: judged, self: SECOND, audit: audit({}), ...await guardsOf(judged, 'KBF V2', SECOND) })
  assert.deepEqual(blocked.dropped.map((row) => row.code), ['third-opinion'])
  const { suite } = chainOf({ kbf: [kbf(FIRST, KBF_V2_VERDICT.DIFF)] })
  const codes = async (auditor: string) => (
    (await prepareKbfV2({ suite, self: auditor, audit: audit({ kbf: 'flag' }), ...await guardsOf(suite, 'KBF V2', auditor) })).dropped.map((row) => [row.code, row.held === true])
  )
  assert.deepEqual(await codes(THIRD), [['third-opinion', false]], 'not its turn')
  // Its turn: the rule lets it through to the same-check, which holds it while the first evidence is unreadable.
  assert.deepEqual(await codes(SECOND), [['confirmation-hold', true]])
})

test('KBF V2: the confirmer asked for a check two auditors did not both flag is no third opinion', async () => {
  // FIRST flagged the questions and SECOND the randomness check: each waits at 1 of 2, and THIRD is asked.
  const { suite } = chainOf({ kbf: [kbf(FIRST, KBF_V2_VERDICT.DIFF, 1), kbf(SECOND, KBF_V2_VERDICT.DIFF, 2)] })
  const guards = await guardsOf(suite, 'KBF V2', THIRD)
  const prepared = await prepareKbfV2({ suite, self: THIRD, audit: audit({ kbf: 'flag' }), alreadyOnChain: guards.alreadyOnChain, thirdOpinion: guards.thirdOpinion })
  assert.deepEqual(prepared.results.map((row) => row.verdict), [KBF_V2_VERDICT.DIFF])
})

test('the confirmation roster is each contract\'s own: a KBF-only auditor is never the billing confirmer', async () => {
  const { suite } = chainOf({ billing: [bill(FIRST, BILLING_VERDICT.FAULT, INPUT)], roles: new Map([[SECOND, AUDITOR_ROLE.KBF]]) })
  const faulted = audit({ overhead: 'flag' })
  const asked = await prepareBilling({ suite, self: THIRD, audit: faulted, ...await guardsOf(suite, 'billing', THIRD) })
  assert.deepEqual(asked.dropped.map((row) => row.code), ['confirmation-hold'], 'THIRD is the confirmer, since SECOND cannot act on billing')
})

test('a recent DIFF holds a KBF V2 result that could clear it, never another DIFF and never billing', async () => {
  const { suite } = chainOf({ kbfStatus: { modelHash: modelHash(MODEL), verdict: KBF_V2_VERDICT.DIFF, epoch: EPOCH - 1n, diffChecks: 1, updatedAt: 1n } })
  const guards = await guardsOf(suite, 'KBF V2', FIRST)
  const same = await prepareKbfV2({ suite, self: FIRST, audit: audit({}), ...guards })
  assert.deepEqual(same.dropped.map((row) => row.code), ['diff-hold'])
  assert.match(same.dropped[0]!.reason, /stands until epoch 13/)
  const diff = await prepareKbfV2({ suite, self: FIRST, audit: audit({ kbf: 'flag' }), ...guards })
  assert.deepEqual(diff.results.map((row) => row.verdict), [KBF_V2_VERDICT.DIFF])
  const billingGuards = await guardsOf(suite, 'billing', FIRST)
  assert.equal(billingGuards.diffHold, undefined)
  assert.equal((await prepareBilling({ suite, self: FIRST, audit: audit({}), ...billingGuards })).results.length, 1)
})

test('billing: a price flag is no opinion, sent by anyone beside another auditor\'s audit, and never blocks one', async () => {
  // Another auditor's price-only FAULT does not stand in the way of a CLEAN or a test FAULT.
  const priced = chainOf({ billing: [bill(FIRST, BILLING_VERDICT.FAULT, PRICE)] }).suite
  const clean = await prepareBilling({ suite: priced, self: THIRD, audit: audit({}), ...await guardsOf(priced, 'billing', THIRD) })
  assert.deepEqual(clean.results.map((row) => row.verdict), [BILLING_VERDICT.CLEAN])
  // Another auditor's CLEAN blocks a CLEAN, not a price flag, whether or not the seller was audited here.
  const judged = chainOf({ billing: [bill(FIRST, BILLING_VERDICT.CLEAN)] }).suite
  const guards = await guardsOf(judged, 'billing', SECOND)
  assert.deepEqual((await prepareBilling({ suite: judged, self: SECOND, audit: audit({}), ...guards })).dropped.map((row) => row.code), ['third-opinion'])
  for (const price of [audit({ price: true }), audit({ priceAlone: true })]) {
    const sent = await prepareBilling({ suite: judged, self: SECOND, audit: price, ...guards })
    assert.deepEqual(sent.results.map((row) => [row.verdict, row.faultFlags]), [[BILLING_VERDICT.FAULT, PRICE]])
  }
  // A test flag the rule blocks still leaves the price flag.
  const both = await prepareBilling({ suite: judged, self: SECOND, audit: audit({ price: true, overhead: 'flag' }), ...guards })
  assert.deepEqual(both.results.map((row) => row.faultFlags), [PRICE])
  assert.deepEqual(both.heldFlags, [], 'nothing waits: the seller keeps its other auditor\'s verdict')
})

test('billing: tests held by the same-check send the price flag once, not on every submit', async () => {
  const { chain, suite } = chainOf({ billing: [bill(FIRST, BILLING_VERDICT.FAULT, INPUT)] })
  const row = audit({ price: true, overhead: 'flag' })
  const first = await prepareBilling({ suite, self: SECOND, audit: row, ...await guardsOf(suite, 'billing', SECOND) })
  assert.deepEqual(first.results.map((result) => result.faultFlags), [PRICE])
  assert.equal(first.heldFlags.length, 1)
  chain.billing = [...chain.billing, bill(SECOND, BILLING_VERDICT.FAULT, PRICE)]
  const again = await prepareBilling({ suite, self: SECOND, audit: row, ...await guardsOf(suite, 'billing', SECOND) })
  assert.deepEqual(again.results, [])
  assert.deepEqual(again.dropped.map((drop) => drop.code), ['already-on-chain'])
})

test('a result of every billing verdict goes through the same-check, not a FAULT alone', async () => {
  const { suite } = chainOf()
  const asked: number[] = []
  for (const row of [audit({}), audit({ billing: 'undecided' as Outcome }), audit({ overhead: 'flag' })]) {
    await prepareBilling({ suite, self: FIRST, audit: row, sameCheck: async (_model, candidates) => {
      asked.push(...candidates.map((candidate) => candidate.verdict))
      return candidates.map(() => null)
    } })
  }
  assert.deepEqual(asked, [BILLING_VERDICT.CLEAN, BILLING_VERDICT.UNDETERMINED, BILLING_VERDICT.FAULT])
  const dropped = await prepareBilling({ suite, self: FIRST, audit: audit({}), sameCheck: async () => [{ kind: 'exclude', code: 'repeated-test-open', reason: 'the waiting test is open' }] })
  assert.deepEqual(dropped.dropped.map((row) => row.code), ['repeated-test-open'])
})

test('the waiting DIFF a sent row answers is stored in its evidence, and the evidence hash covers it', async () => {
  const { suite } = chainOf()
  const sameCheck = async () => [{ kind: 'send' as const, confirmation: CONFIRMATION }]
  for (const [original, prepared] of [
    [audit({ kbf: 'flag' }), await prepareKbfV2({ suite, self: FIRST, audit: audit({ kbf: 'flag' }), sameCheck })],
    [audit({ overhead: 'flag' }), await prepareBilling({ suite, self: FIRST, audit: audit({ overhead: 'flag' }), sameCheck })],
  ] as const) {
    assert.deepEqual(prepared.audit!.evidence.results[0]!.confirmation, CONFIRMATION)
    assert.equal(prepared.audit!.evidenceHash, canonicalHashBytes32(prepared.audit!.evidence))
    assert.notEqual(prepared.audit!.evidenceHash, original.evidenceHash)
    assert.equal(canonicalJsonStringify(original.evidence).includes('confirmation'), false, 'the prepared audit itself is left as it was')
  }
  // With nothing to attach, KBF V2 and billing keep naming one document.
  const plain = audit({})
  const none = async () => [null]
  assert.equal((await prepareKbfV2({ suite, self: FIRST, audit: plain, sameCheck: none })).audit!.evidenceHash, plain.evidenceHash)
  assert.equal((await prepareBilling({ suite, self: FIRST, audit: plain, sameCheck: none })).audit!.evidenceHash, plain.evidenceHash)
})

test('the last read before a send reads the reports again and holds a row that changed since', async () => {
  const { chain, suite } = chainOf()
  const original = audit({})
  const kbfPrepared = await prepareKbfV2({ suite, self: SECOND, audit: original, ...await guardsOf(suite, 'KBF V2', SECOND) })
  const billingPrepared = await prepareBilling({ suite, self: SECOND, audit: original, ...await guardsOf(suite, 'billing', SECOND) })
  const recheck = {
    kbf: () => recheckKbfV2(suite, SECOND, kbfPrepared.audit!, { original, results: kbfPrepared.results, guards: () => guardsOf(suite, 'KBF V2', SECOND) }),
    billing: () => recheckBilling(suite, SECOND, billingPrepared.audit!, { original, results: billingPrepared.results, guards: () => guardsOf(suite, 'billing', SECOND) }),
  }
  const reads = [chain.kbfReads, chain.billingReads]
  assert.deepEqual([await recheck.kbf(), await recheck.billing()], [null, null])
  assert.deepEqual([chain.kbfReads, chain.billingReads], reads.map((count) => count + 1), 'the chain is read again')

  // Another auditor judged the seller meanwhile.
  chain.kbf = [kbf(FIRST, KBF_V2_VERDICT.SAME)]
  chain.billing = [bill(FIRST, BILLING_VERDICT.CLEAN)]
  assert.match((await recheck.kbf())!, /^1 of its 1 result\(s\) changed since it was prepared \(agent 7: already judged this epoch/)
  assert.match((await recheck.billing())!, /already judged this epoch/)
  // This auditor's own transaction of an earlier attempt was mined meanwhile.
  chain.kbf = [kbf(SECOND, KBF_V2_VERDICT.SAME)]
  chain.billing = [bill(SECOND, BILLING_VERDICT.CLEAN)]
  assert.match((await recheck.kbf())!, /already recorded on chain/)
  assert.match((await recheck.billing())!, /already recorded on chain/)
  // A waiting DIFF appeared: the prepared SAME is not its confirmation as it stands.
  chain.kbf = [kbf(FIRST, KBF_V2_VERDICT.DIFF)]
  assert.match((await recheck.kbf())!, /could not be read from its published evidence/)
  // A failed read never lets a send through.
  chain.fail = true
  assert.match((await recheck.kbf())!, /^could not re-read this epoch's reports right before sending \(rpc down\)/)
  assert.match((await recheck.billing())!, /^could not re-read this epoch's reports/)
})

test('the last read before a send holds a row whose answered DIFF is another one now', async () => {
  const { suite } = chainOf()
  const original = audit({ kbf: 'flag' })
  const answering = (confirmation: SameCheckConfirmationV1): ModuleGuards => ({
    alreadyOnChain: async (_model, rows) => rows.map(() => false), thirdOpinion: async (_model, rows) => rows.map(() => null),
    sameCheck: async () => [{ kind: 'send', confirmation }],
  })
  const prepared = await prepareKbfV2({ suite, self: FIRST, audit: original, ...answering(CONFIRMATION) })
  const recheck = (confirmation: SameCheckConfirmationV1) => recheckKbfV2(suite, FIRST, prepared.audit!, { original, results: prepared.results, guards: async () => answering(confirmation) })
  assert.equal(await recheck(CONFIRMATION), null)
  assert.match((await recheck({ ...CONFIRMATION, reportedAt: 2 }))!, /the waiting DIFF it answers changed/)
})
