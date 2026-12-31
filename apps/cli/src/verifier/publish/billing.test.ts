import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import {
  AUDITOR_ROLE, INTEGRITY_CHECK, INTEGRITY_VERDICT, integrityFlag, modelHash,
  type IntegrityCheckConfig, type IntegrityServiceResult, type VerificationV2Suite,
} from '@antseed/node/payments'
import type { AuditCheckId, CheckReading } from '../audit-checks.js'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit, type ResultReadings } from '../model-audit.js'
import { NODE_ERROR, UNKNOWN_AGENT } from '../own-agents.test-support.js'
import { describeChecks, prepareBilling, recheckBilling, sendBilling } from './billing.js'
import { decide, type FirstFlag } from '../same-check.js'
import type { ModuleGuards } from './v2-common.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const PAYOUT = getAddress('0x' + '5'.repeat(40))
/** Another key of this auditor's operator: the same payout address in epoch 12, its own in any other. */
const SIBLING = getAddress('0x' + '4'.repeat(40))
const SELLER_OWNER = getAddress('0x' + '9'.repeat(40))
const MODEL = 'example-model'
const SERVICE_HASH = '0x' + 'ab'.repeat(32)
const INPUT = integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL)
const OBSERVE: IntegrityCheckConfig = { enabled: true, penaltyBps: 0, requiredReports: 2 }
const cut = (penaltyBps: number, requiredReports = 2): IntegrityCheckConfig => ({ enabled: true, penaltyBps, requiredReports })
/** By bit: input 10%, output 50%, cache 50%, claim observe-only, and tokenizer 50% with one report. */
const DEFAULT = [cut(1_000), cut(5_000), cut(5_000), OBSERVE, cut(5_000, 1)]

interface FakeInput {
  checks?: IntegrityCheckConfig[]
  /** The report `reportedBy` (default: the payout address) has on chain this round. */
  reported?: { verdict: number; flags: number }
  reportedBy?: string
  payout?: string
  /** Who owns the sellers' agents, or why the read failed. */
  owner?: string | Error
  canAct?: boolean
  /** The chain's current epoch; default 12, the audited one. */
  epoch?: bigint
  /** The service's recorded FAULT, counting until (not in) `validUntilEpoch`; none by default. */
  recordedFault?: { faultFlags: number; validUntilEpoch: bigint }
}

function fakeSuite(input: FakeInput = {}) {
  const submitted: unknown[] = []
  const asked: unknown[][] = []
  const payout = input.payout ?? SELF
  const reportFor = (reporter: string) => (reporter === (input.reportedBy ?? payout) ? input.reported : undefined)
  const suite = {
    registry: { currentEpoch: async () => input.epoch ?? 12n },
    auditorRegistry: {
      canActAt: async (...args: unknown[]) => { asked.push(args); return input.canAct ?? true },
      payoutOfAt: async (address: string, epoch: bigint) => (address === SELF || (address === SIBLING && epoch === 12n) ? payout : address),
    },
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => input.owner ?? SELLER_OWNER),
    integrity: {
      checkConfigs: async () => input.checks ?? DEFAULT,
      reportRound: async () => 0n,
      reportKey: async () => '0x' + '00'.repeat(32),
      serviceStatus: async () => ({ verdict: INTEGRITY_VERDICT.NONE, faultFlags: 0, validUntilEpoch: 0n, ...(input.recordedFault ? { verdict: INTEGRITY_VERDICT.FAULT, ...input.recordedFault } : {}) }),
      reportOf: async (_key: string, reporter: string) => ({ verdict: reportFor(reporter)?.verdict ?? INTEGRITY_VERDICT.NONE, faultFlags: reportFor(reporter)?.flags ?? 0 }),
      simulateSubmit: async (_from: string, submit: unknown) => { submitted.push(submit) },
      submitIntegrityAudits: async () => ({ hash: '0x' + '0'.repeat(64), blockNumber: 1 }),
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite
  return { suite, submitted, asked }
}

interface Row { agentId: string; readings: CheckReading[]; confirming?: { checks: AuditCheckId[]; reportedAt: number }; extra?: Partial<ModelAuditSellerResultV1>; billing?: ResultReadings['billing'] }
const billed = (check: CheckReading['check'], outcome: CheckReading['outcome']): CheckReading => ({ check, subject: 'billing', outcome })
const clean = (agentId: string, extra: Partial<Row> = {}): Row => ({ agentId, readings: [billed('billing', 'pass'), billed('input-overhead', 'pass')], ...extra })
const fault = (agentId: string, extra: Partial<Row> = {}): Row => ({ agentId, readings: [billed('billing', 'pass'), billed('input-overhead', 'flag')], ...extra })
const unsure = (agentId: string): Row => ({ agentId, readings: [billed('billing', 'pass'), billed('input-overhead', 'inconclusive')] })

/** One model audit of epoch 12 as `prepareModelAudits` builds it: each row on its own reference, with its own audit file. */
function auditOf(rows: Row[]): PreparedModelAudit {
  const results = rows.map(({ agentId, confirming, extra }) => ({
    agentId, peerId: '0x' + '2'.repeat(40), serviceHash: SERVICE_HASH, service: MODEL, auditedAt: 100, referenceId: `ref-${agentId}`,
    audit: { auditId: agentId, evidencePath: `../sellers/${agentId}.json`, evidenceHash: '0x00' }, ...(confirming ? { confirming } : {}), ...extra,
  })) as unknown as ModelAuditSellerResultV1[]
  const rules = [...new Set(results.flatMap((row) => row.decisionRule ?? []))].map((id) => ({ id }))
  const evidence = {
    version: 1, kind: 'antseed-verifier-model-audit-evidence', runId: 'run', epoch: '12', auditor: SELF, model: MODEL, modelHash: modelHash(MODEL),
    part: 1, partCount: 1, references: results.map(({ referenceId }) => ({ referenceId })),
    ...(rules.length > 0 ? { extensionRules: rules } : {}), results, excluded: [],
  } as unknown as PreparedModelAudit['evidence']
  const keys = rows.map((row) => resultTimeKey(row.agentId, SERVICE_HASH))
  return {
    key: MODEL, model: MODEL, modelHash: modelHash(MODEL), expectedEpoch: 12n, evidence,
    evidenceHash: canonicalHashBytes32(evidence), evidencePath: '/evidence/run/x billing.evidence.json', results: [],
    references: results.map(({ referenceId }) => ({ path: `/evidence/run/references/${referenceId}.json`, reference: { referenceId } })) as unknown as PreparedModelAudit['references'],
    auditEvidencePaths: rows.map((row) => `/evidence/sellers/${row.agentId}.json`), referenceEvidence: [],
    auditedAt: Object.fromEntries(keys.map((key) => [key, 100])),
    readings: Object.fromEntries(rows.map((row, index) => [
      keys[index]!, {
        readings: row.readings, questions: 'SAME' as const, confirming: row.confirming?.checks ?? null,
        billing: row.billing ?? { diffFindings: row.readings.some((entry) => entry.check === 'billing' && entry.outcome === 'flag') ? ['INFLATED_INPUT'] : [], findings: [] },
      },
    ])),
  }
}

const prepare = (rows: Row[], fake: FakeInput = {}, more: Partial<Parameters<typeof prepareBilling>[0]> = {}) => (
  prepareBilling({ suite: fakeSuite(fake).suite, self: SELF, audit: auditOf(rows), ...more })
)
const sent = (results: readonly IntegrityServiceResult[]) => results.map((row) => [row.agentId, row.verdict, row.faultFlags])
const codes = (prepared: Awaited<ReturnType<typeof prepare>>) => prepared.dropped.map((row) => [row.agentId, row.code])

test('each seller gets its billing verdict, with the check bits of a FAULT', async () => {
  const prepared = await prepare([clean('7'), fault('8'), unsure('9')])
  assert.deepEqual(sent(prepared.results), [[7n, INTEGRITY_VERDICT.CLEAN, 0], [8n, INTEGRITY_VERDICT.FAULT, INPUT], [9n, INTEGRITY_VERDICT.UNDETERMINED, 0]])
  assert.deepEqual(prepared.audit!.results.map((row) => row.verdict), [INTEGRITY_VERDICT.CLEAN, INTEGRITY_VERDICT.FAULT, INTEGRITY_VERDICT.UNDETERMINED])
  assert.deepEqual(prepared.dropped, [])
  assert.match(prepared.reasons[resultTimeKey(8n, SERVICE_HASH)]!, /INPUT_OVERBILL/)
})

test('a seller no billing test ran on gets no row, so nothing replaces its live verdict', async () => {
  const inactive = { ...billed('billing', 'flag'), inactive: 'not on this network' } as unknown as CheckReading
  const prepared = await prepare([{ agentId: '7', readings: [inactive] }, { agentId: '8', readings: [{ check: 'kbf', subject: 'model', outcome: 'flag' }] }])
  assert.equal(prepared.audit, null)
  assert.deepEqual(codes(prepared), [[7n, 'no-billing-test'], [8n, 'no-billing-test']])
})

test('nothing is prepared without the contract, the integrity role in the current epoch, or once the epoch moved on', async () => {
  const off = await prepareBilling({ suite: { ...fakeSuite().suite, integrity: null } as unknown as VerificationV2Suite, self: SELF, audit: auditOf([clean('7')]) })
  assert.match(off.reason!, /not configured/)
  const { suite, asked } = fakeSuite({ canAct: false })
  assert.match((await prepareBilling({ suite, self: SELF, audit: auditOf([clean('7')]) })).reason!, /has no integrity role in epoch 12/)
  assert.deepEqual(asked, [[SELF, 12n, AUDITOR_ROLE.INTEGRITY]])
  const closed = await prepare([clean('7')], { epoch: 13n })
  assert.deepEqual([closed.audit, closed.closed], [null, true])
  assert.match(closed.reason!, /take only the current epoch \(13\); this audit is of epoch 12/)
})

test('the payout address is the voter: a sibling key\'s report is already on chain, one under the key itself is nobody\'s', async () => {
  const reported = { verdict: INTEGRITY_VERDICT.FAULT, flags: INPUT }
  const sibling = await prepare([fault('7')], { payout: PAYOUT, reported })
  assert.deepEqual([sibling.audit, codes(sibling)], [null, [[7n, 'already-on-chain']]])
  assert.equal((await prepare([fault('7')], { payout: PAYOUT, reportedBy: SELF, reported })).results.length, 1)
  // Without a payout address the registry answers with the key itself.
  assert.deepEqual(codes(await prepare([fault('7')], { payout: SELF, reportedBy: SELF, reported })), [[7n, 'already-on-chain']])
})

test('the same verdict with other check bits goes out again', async () => {
  const other = { verdict: INTEGRITY_VERDICT.FAULT, flags: integrityFlag(INTEGRITY_CHECK.TOKENIZER) }
  assert.deepEqual(sent((await prepare([fault('7')], { reported: other })).results), [[7n, INTEGRITY_VERDICT.FAULT, INPUT]])
})

test('two keys with one payout: a seller owned by the key, its payout address or the other key is left out', async () => {
  for (const owner of [SELF, PAYOUT, SIBLING]) {
    const prepared = await prepare([clean('7')], { payout: PAYOUT, owner })
    assert.deepEqual([prepared.audit, codes(prepared)], [null, [[7n, 'self-audit']]], owner)
  }
  assert.deepEqual(codes(await prepare([clean('7')], { payout: PAYOUT })), [])
})

test('an owner that cannot be read stops the billing audit; an agent the registry does not know is nobody\'s own', async () => {
  for (const owner of [new Error('request timeout'), NODE_ERROR]) {
    await assert.rejects(prepare([clean('7')], { payout: PAYOUT, owner }), /could not read who owns agent 7: /)
  }
  assert.deepEqual(codes(await prepare([clean('7')], { payout: PAYOUT, owner: UNKNOWN_AGENT })), [])
})

test('a row left out keeps nothing in the evidence, its references, its audit files, its rules or its audit time', async () => {
  const rule = (id: string) => ({ extra: { decisionRule: id } as unknown as Partial<ModelAuditSellerResultV1> })
  const original = auditOf([clean('7', rule('rule-a')), clean('8', rule('rule-b'))])
  const before = structuredClone(original)
  const dropping = (agentId: bigint) => prepareBilling({
    suite: fakeSuite().suite, self: SELF, audit: original,
    thirdOpinion: async (_model, rows) => rows.map((row) => (row.agentId === agentId ? 'judged by another auditor' : null)),
  })
  const only7 = (await dropping(8n)).audit!
  assert.deepEqual(only7.evidence.results.map((row) => row.agentId), ['7'])
  assert.equal(only7.evidence.results.length, only7.results.length)
  assert.deepEqual(only7.evidence.references.map((entry) => entry.referenceId), ['ref-7'])
  assert.deepEqual(only7.references.map((entry) => entry.reference.referenceId), ['ref-7'])
  assert.deepEqual(only7.auditEvidencePaths, ['/evidence/sellers/7.json'])
  assert.deepEqual(Object.keys(only7.auditedAt!), [resultTimeKey(7n, SERVICE_HASH)])
  assert.deepEqual(only7.evidence.extensionRules?.map((entry) => entry.id), ['rule-a'])
  assert.equal(only7.evidenceHash, canonicalHashBytes32(only7.evidence))
  // Other rows are other evidence, in a file of its own.
  const only8 = (await dropping(7n)).audit!
  assert.equal(new Set([original, only7, only8].map((entry) => entry.evidenceHash)).size, 3)
  assert.equal(new Set([original, only7, only8].map((entry) => entry.evidencePath)).size, 3)
  assert.deepEqual(original, before, 'the prepared audit itself is left as it was')
})

test('without a publication only the FAULTs are held, after the guards have judged them', async () => {
  const rows = [clean('7'), fault('8'), unsure('9')]
  const held = await prepare(rows, {}, { allowFault: false })
  assert.deepEqual(held.results.map((row) => row.agentId), [7n, 9n])
  assert.deepEqual(held.dropped.map((row) => [row.agentId, row.code, row.held]), [[8n, 'unpublished-fault', true]])
  assert.deepEqual(held.audit!.evidence.results.map((row) => row.agentId), ['7', '9'])
  // A FAULT already on chain, or that this auditor may not send anyway, is not one a publication would let out.
  const reported = await prepare([fault('8')], { reported: { verdict: INTEGRITY_VERDICT.FAULT, flags: INPUT } }, { allowFault: false })
  assert.deepEqual(reported.dropped.map((row) => [row.code, row.held]), [['already-on-chain', undefined]])
  const third = await prepare([fault('8')], {}, { allowFault: false, thirdOpinion: async () => ['judged by two others'] })
  assert.deepEqual(codes(third), [[8n, 'third-opinion']])
})

test('confirming a tokenizer FAULT, another billing flag neither stands for it nor replaces it', async () => {
  const REPORTED_AT = 1_000
  const readings = (tokens: CheckReading['outcome']): CheckReading[] => [billed('billing', 'flag'), billed('input-overhead', 'pass'), billed('tokens', tokens)]
  const confirming = { checks: ['tokens' as const], reportedAt: REPORTED_AT }
  const extra = { auditedAt: REPORTED_AT + 7_200 }
  const waiting: FirstFlag = { auditor: PAYOUT, peerId: '0x' + '2'.repeat(40), evidenceUri: 'ipfs://example', evidenceHash: '0x00', reportedAt: REPORTED_AT, checks: ['tokens'] }
  const sameCheck: ModuleGuards['sameCheck'] = async (_model, rows) => rows.map((row) => decide(row, [waiting]))
  // It passed on the repeat: the waiting report is cleared. It decided nothing: an UNDETERMINED answers it, never a FAULT
  // of the billing test that nobody else reported.
  const cleared = await prepare([{ agentId: '7', readings: readings('pass'), confirming, extra }], {}, { sameCheck })
  assert.deepEqual([sent(cleared.results), cleared.dropped], [[[7n, INTEGRITY_VERDICT.CLEAN, 0]], []])
  assert.equal(cleared.audit!.evidence.results[0]!.confirmation?.passedCheck, 'tokens')
  const open = await prepare([{ agentId: '7', readings: readings('inconclusive'), confirming, extra }], {}, { sameCheck })
  assert.deepEqual([sent(open.results), open.dropped], [[[7n, INTEGRITY_VERDICT.UNDETERMINED, 0]], []])
  // Made to confirm a KBF V2 report only, the same audit is a first look: its FAULT is the billing test's.
  const look = await prepare([{ agentId: '7', readings: readings('pass'), confirming: { checks: ['kbf'], reportedAt: REPORTED_AT }, extra }])
  assert.deepEqual(sent(look.results), [[7n, INTEGRITY_VERDICT.FAULT, INPUT]])
})

test('a tokenizer FAULT is marked as needing no second auditor', async () => {
  const mismatch = (agentId: string, billing: CheckReading['outcome']) => ({ agentId, readings: [billed('billing', billing), billed('input-overhead', 'pass'), billed('tokens', 'flag')] })
  const prepared = await prepare([fault('7'), mismatch('8', 'pass'), mismatch('9', 'flag')])
  assert.deepEqual([...prepared.provenAlone], [resultTimeKey(8n, SERVICE_HASH)], 'the billing flag of 9 still needs one')
})

test('a repeat of the billing test answers a waiting FAULT only on the bit it names', async () => {
  const REPORTED_AT = 1_000
  const OUTPUT = integrityFlag(INTEGRITY_CHECK.OUTPUT_OVERBILL)
  const confirming = { checks: ['billing' as const], reportedAt: REPORTED_AT }
  const extra = { auditedAt: REPORTED_AT + 7_200 }
  const guard = (checkFlags: number): ModuleGuards['sameCheck'] => async (_model, rows) => rows.map((row) => decide(row, [{
    auditor: PAYOUT, peerId: '0x' + '2'.repeat(40), evidenceUri: 'ipfs://example', evidenceHash: '0x00', reportedAt: REPORTED_AT, checks: ['billing'], checkFlags,
  }]))
  const repeat = (outcome: CheckReading['outcome'], billing: Row['billing'], waiting: number, beside = [billed('input-overhead', 'pass')]) => prepare(
    [{ agentId: '7', readings: [billed('billing', outcome), ...beside], billing, confirming, extra }], {}, { sameCheck: guard(waiting) },
  )
  const inflatedOutput = { diffFindings: ['OUTPUT_INFLATED'], findings: ['OUTPUT_INFLATED'] }
  assert.deepEqual(sent((await repeat('flag', inflatedOutput, OUTPUT)).results), [[7n, INTEGRITY_VERDICT.FAULT, OUTPUT]])
  // Input overbilling waits: an output fault is another fault, which the contract counts by itself.
  assert.deepEqual(codes(await repeat('flag', inflatedOutput, INPUT)), [[7n, 'other-test-only']])
  // A pass whose output could not be judged clears an input fault, never an output fault.
  const hidden = { diffFindings: [], findings: [], outputUnjudged: true as const }
  assert.deepEqual(sent((await repeat('pass', hidden, INPUT)).results), [[7n, INTEGRITY_VERDICT.CLEAN, 0]])
  assert.deepEqual(codes(await repeat('pass', hidden, OUTPUT)), [[7n, 'repeated-test-open']])
  assert.deepEqual(sent((await repeat('pass', { diffFindings: [], findings: [] }, OUTPUT)).results), [[7n, INTEGRITY_VERDICT.CLEAN, 0]])
  // An input fault stays when every reply was free, unless the paid input overhead check passed.
  const free = { diffFindings: [], findings: ['INFLATED_INPUT'], inputUnjudged: true as const }
  assert.deepEqual(codes(await repeat('pass', free, INPUT, [])), [[7n, 'repeated-test-open']])
  assert.deepEqual(sent((await repeat('pass', free, INPUT)).results), [[7n, INTEGRITY_VERDICT.CLEAN, 0]])
  assert.deepEqual(codes(await repeat('pass', free, INPUT, [{ ...billed('input-overhead', 'pass'), unpaid: true }])), [[7n, 'repeated-test-open']])
  // Nor a cache fault, when the calls that could show one were answered only on a retry.
  const CACHE = integrityFlag(INTEGRITY_CHECK.IMPOSSIBLE_CACHE)
  assert.deepEqual(codes(await repeat('pass', { diffFindings: [], findings: [], cacheUnjudged: true }, CACHE)), [[7n, 'repeated-test-open']])
  assert.deepEqual(sent((await repeat('pass', { diffFindings: [], findings: [] }, CACHE)).results), [[7n, INTEGRITY_VERDICT.CLEAN, 0]])
})

test('a CLEAN never counts against a live FAULT on a check this audit could not judge', async () => {
  const [OUTPUT, CACHE, TOKENIZER] = [INTEGRITY_CHECK.OUTPUT_OVERBILL, INTEGRITY_CHECK.IMPOSSIBLE_CACHE, INTEGRITY_CHECK.TOKENIZER].map((bit) => integrityFlag(bit)) as [number, number, number]
  const live = (faultFlags: number): FakeInput => ({ recordedFault: { faultFlags, validUntilEpoch: 13n } })
  const hidden = clean('7', { billing: { diffFindings: [], findings: [], outputUnjudged: true } })
  const retried = clean('7', { billing: { diffFindings: [], findings: [], cacheUnjudged: true } })
  const left = async (row: Row, fake: FakeInput) => { const prepared = await prepare([row], fake); return [sent(prepared.results), codes(prepared)] }
  const SENT = [[[7n, INTEGRITY_VERDICT.CLEAN, 0]], []]
  const LEFT_OUT = [[], [[7n, 'live-fault-unjudged']]]
  assert.deepEqual(await left(hidden, live(OUTPUT)), LEFT_OUT)
  assert.deepEqual(await left(hidden, live(INPUT | OUTPUT)), LEFT_OUT, 'clearing takes every check of the fault')
  assert.deepEqual(await left(retried, live(CACHE)), LEFT_OUT)
  assert.deepEqual(await left(clean('7'), live(TOKENIZER)), LEFT_OUT, 'the token count did not pass here')
  // A confirmation of the billing test alone, every reply free.
  const free: Row = {
    agentId: '7', readings: [billed('billing', 'pass')], confirming: { checks: ['billing'], reportedAt: 1 },
    billing: { diffFindings: [], findings: ['INFLATED_INPUT'], inputUnjudged: true },
  }
  assert.deepEqual(await left(free, live(INPUT)), LEFT_OUT)
  const beside = (overhead: CheckReading): Row => ({ ...free, readings: [...free.readings, overhead] })
  assert.deepEqual(await left(beside({ ...billed('input-overhead', 'pass'), unpaid: true }), live(INPUT)), LEFT_OUT)
  assert.deepEqual(await left(beside(billed('input-overhead', 'pass')), live(INPUT)), SENT)
  assert.deepEqual(await left(free, live(CACHE)), SENT)
  assert.match((await prepare([hidden], live(OUTPUT))).dropped[0]!.reason, /could not judge what the live FAULT is about \(OUTPUT_OVERBILL\)/)
  // What it did judge, it helps to clear; an expired fault and a seller without one hold nothing.
  assert.deepEqual(await left(hidden, live(INPUT)), SENT)
  assert.deepEqual(await left(clean('7'), live(INPUT | OUTPUT | CACHE)), SENT)
  const counted = clean('7')
  counted.readings.push(billed('tokens', 'pass'))
  assert.deepEqual(await left(counted, live(TOKENIZER)), SENT)
  assert.deepEqual(await left(hidden, { recordedFault: { faultFlags: OUTPUT, validUntilEpoch: 12n } }), SENT)
  assert.deepEqual(await left(hidden, {}), SENT)
})

test('sendBilling names the epoch it expects and sends the prepared rows with their flags', async () => {
  const { suite, submitted } = fakeSuite()
  const { audit, results } = await prepare([fault('7')])
  await sendBilling({ suite, signer: { getAddress: async () => SELF } as never, audit: audit!, results, evidenceUri: 'ipfs://example' })
  assert.deepEqual(submitted, [[{ auditor: SELF, epoch: 12n, modelHash: modelHash(MODEL), evidenceHash: audit!.evidenceHash, evidenceUri: 'ipfs://example', serviceResults: results, signature: '0x' }]])
})

test('the last read before a send stops it once the epoch, the role or the rows have changed', async () => {
  const original = auditOf([clean('7'), fault('8')])
  const { audit, results } = await prepareBilling({ suite: fakeSuite().suite, self: SELF, audit: original })
  const again = (fake: FakeInput, allowFault?: boolean) => recheckBilling(fakeSuite(fake).suite, SELF, audit!, {
    original, results, guards: async () => ({}) as ModuleGuards, ...(allowFault === undefined ? {} : { allowFault }),
  })
  assert.equal(await again({}), null)
  assert.match((await again({ epoch: 13n }))!, /the epoch moved on to 13/)
  assert.match((await again({ canAct: false }))!, /lost its integrity role/)
  assert.notEqual(await again({ reported: { verdict: INTEGRITY_VERDICT.FAULT, flags: INPUT } }), null, 'a sibling key reported it meanwhile')
  assert.notEqual(await again({ checks: [OBSERVE, ...DEFAULT.slice(1)] }), null, 'the check lost its penalty')
  assert.notEqual(await again({}, false), null, 'its FAULT is not published')
  const tokenizerFault = { faultFlags: integrityFlag(INTEGRITY_CHECK.TOKENIZER), validUntilEpoch: 13n }
  assert.match((await again({ recordedFault: tokenizerFault }))!, /could not judge what the live FAULT is about/, 'a FAULT was recorded meanwhile')
})

test('v2-status names what raises each check bit, 0 to 7', async () => {
  const lines = await describeChecks(fakeSuite({ checks: [{ enabled: false, penaltyBps: 0, requiredReports: 0 }, ...DEFAULT.slice(1)] }).suite)
  assert.deepEqual(lines.map((line) => line.split(':')[0]), [
    'bit 0 INPUT_OVERBILL', 'bit 1 OUTPUT_OVERBILL', 'bit 2 IMPOSSIBLE_CACHE', 'bit 3 CLAIM_OVERCHARGE', 'bit 4 TOKENIZER',
    'bit 5 SIGNATURE_ANTHROPIC', 'bit 6 SIGNATURE_OPENAI', 'bit 7 SIGNATURE_GOOGLE',
  ])
  assert.match(lines[0]!, /disabled/)
  assert.match(lines[5]!, /disabled \(not raised/)
  assert.match(lines[3]!, /observe/)
})
