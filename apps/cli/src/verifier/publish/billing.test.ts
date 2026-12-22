import assert from 'node:assert/strict'
import test from 'node:test'
import { ZeroAddress, getAddress } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import {
  AUDITOR_ROLE, BILLING_CHECK, BILLING_MAX_RESULTS, BILLING_VERDICT, billingFlag, modelHash,
  type BillingCheckConfig, type BillingServiceResult, type VerificationV2Suite,
} from '@antseed/node/payments'
import type { AuditCheckId, CheckReading } from '../audit-checks.js'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit, type ResultReadings } from '../model-audit.js'
import { describeChecks, prepareBilling, recheckBilling, sendBilling, splitBillingAudit } from './billing.js'
import { PINATA_MAX_MULTIPART_FILES } from '../ipfs-publication.js'
import { decide, type FirstFlag } from '../same-check.js'
import type { ModuleGuards } from './v2-common.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const PAYOUT = getAddress('0x' + '5'.repeat(40))
const SELLER_OWNER = getAddress('0x' + '9'.repeat(40))
const MODEL = 'example-model'
const SERVICE_HASH = '0x' + 'ab'.repeat(32)
const INPUT = billingFlag(BILLING_CHECK.INPUT_OVERBILL)
const OBSERVE: BillingCheckConfig = { enabled: true, penaltyBps: 0 }
const cut = (penaltyBps: number): BillingCheckConfig => ({ enabled: true, penaltyBps })
/** The contract's defaults by bit: input 10%, output 50%, cache 50%, claim observe-only, tokenizer 50%. */
const DEFAULT = [cut(1_000), cut(5_000), cut(5_000), OBSERVE, cut(5_000)]

interface FakeInput {
  checks?: BillingCheckConfig[]
  /** The report `reportedBy` (default: the payout address) has on chain this round. */
  reported?: { verdict: number; flags: number }
  reportedBy?: string
  payout?: string
  owner?: string
  canAct?: boolean
  /** The chain's current epoch; default 12, the audited one. */
  epoch?: bigint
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
      payoutOfAt: async () => payout,
    },
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => input.owner ?? SELLER_OWNER),
    billing: {
      checkConfigs: async () => input.checks ?? DEFAULT,
      reportRound: async () => 0n,
      reportKey: async () => '0x' + '00'.repeat(32),
      reportOf: async (_key: string, reporter: string) => ({ verdict: reportFor(reporter)?.verdict ?? BILLING_VERDICT.NONE, faultFlags: reportFor(reporter)?.flags ?? 0 }),
      simulateSubmit: async (_from: string, submit: unknown) => { submitted.push(submit) },
      submitBillingAudit: async () => ({ hash: '0x' + '0'.repeat(64), blockNumber: 1 }),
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
const sent = (results: readonly BillingServiceResult[]) => results.map((row) => [row.agentId, row.verdict, row.faultFlags])
const codes = (prepared: Awaited<ReturnType<typeof prepare>>) => prepared.dropped.map((row) => [row.agentId, row.code])

test('each seller gets its billing verdict, with the check bits of a FAULT', async () => {
  const prepared = await prepare([clean('7'), fault('8'), unsure('9')])
  assert.deepEqual(sent(prepared.results), [[7n, BILLING_VERDICT.CLEAN, 0], [8n, BILLING_VERDICT.FAULT, INPUT], [9n, BILLING_VERDICT.UNDETERMINED, 0]])
  assert.deepEqual(prepared.audit!.results.map((row) => row.verdict), [BILLING_VERDICT.CLEAN, BILLING_VERDICT.FAULT, BILLING_VERDICT.UNDETERMINED])
  assert.deepEqual(prepared.dropped, [])
  assert.match(prepared.reasons[resultTimeKey(8n, SERVICE_HASH)]!, /INPUT_OVERBILL/)
})

test('a seller no billing test ran on gets no row, so nothing replaces its live verdict', async () => {
  const inactive = { ...billed('billing', 'flag'), inactive: 'not on this network' } as unknown as CheckReading
  const prepared = await prepare([{ agentId: '7', readings: [inactive] }, { agentId: '8', readings: [{ check: 'kbf', subject: 'model', outcome: 'flag' }] }])
  assert.equal(prepared.audit, null)
  assert.deepEqual(codes(prepared), [[7n, 'no-billing-test'], [8n, 'no-billing-test']])
})

test('nothing is prepared without the contract, the billing role in the current epoch, or once the epoch moved on', async () => {
  const off = await prepareBilling({ suite: { ...fakeSuite().suite, billing: null } as unknown as VerificationV2Suite, self: SELF, audit: auditOf([clean('7')]) })
  assert.match(off.reason!, /not configured/)
  const { suite, asked } = fakeSuite({ canAct: false })
  assert.match((await prepareBilling({ suite, self: SELF, audit: auditOf([clean('7')]) })).reason!, /has no billing role in epoch 12/)
  assert.deepEqual(asked, [[SELF, 12n, AUDITOR_ROLE.BILLING]])
  const closed = await prepare([clean('7')], { epoch: 13n })
  assert.deepEqual([closed.audit, closed.closed], [null, true])
  assert.match(closed.reason!, /take only the current epoch \(13\); this audit is of epoch 12/)
})

test('the payout address is the voter: a sibling key\'s report is already on chain, one under the key itself is nobody\'s', async () => {
  const reported = { verdict: BILLING_VERDICT.FAULT, flags: INPUT }
  const sibling = await prepare([fault('7')], { payout: PAYOUT, reported })
  assert.deepEqual([sibling.audit, codes(sibling)], [null, [[7n, 'already-on-chain']]])
  assert.equal((await prepare([fault('7')], { payout: PAYOUT, reportedBy: SELF, reported })).results.length, 1)
  // Without a payout address the key reports as itself.
  assert.deepEqual(codes(await prepare([fault('7')], { payout: ZeroAddress, reportedBy: SELF, reported })), [[7n, 'already-on-chain']])
})

test('the same verdict with other check bits goes out again', async () => {
  const other = { verdict: BILLING_VERDICT.FAULT, flags: billingFlag(BILLING_CHECK.TOKENIZER) }
  assert.deepEqual(sent((await prepare([fault('7')], { reported: other })).results), [[7n, BILLING_VERDICT.FAULT, INPUT]])
})

test('a seller owned by the key or by its payout address is left out', async () => {
  for (const owner of [SELF, PAYOUT]) {
    assert.deepEqual(codes(await prepare([clean('7')], { payout: PAYOUT, owner })), [[7n, 'self-audit']], owner)
  }
  assert.deepEqual(codes(await prepare([clean('7')], { payout: PAYOUT })), [])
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
  const reported = await prepare([fault('8')], { reported: { verdict: BILLING_VERDICT.FAULT, flags: INPUT } }, { allowFault: false })
  assert.deepEqual(reported.dropped.map((row) => [row.code, row.held]), [['already-on-chain', undefined]])
  const third = await prepare([fault('8')], {}, { allowFault: false, thirdOpinion: async () => ['judged by two others'] })
  assert.deepEqual(codes(third), [[8n, 'third-opinion']])
})

test('rows past the contract\'s limit go out in chunks, each an audit of its own with exactly its rows', async () => {
  const total = BILLING_MAX_RESULTS + 1
  const prepared = await prepare(Array.from({ length: total }, (_, index) => clean(String(1_000 + index))))
  assert.equal(prepared.results.length, total)
  const chunks = splitBillingAudit(prepared.audit!, prepared.results)
  assert.deepEqual(chunks.map((chunk) => chunk.results.length), [BILLING_MAX_RESULTS, 1])
  for (const { audit, results } of chunks) {
    const ids = results.map((row) => row.agentId.toString())
    assert.deepEqual(audit.evidence.results.map((row) => row.agentId), ids)
    assert.deepEqual(audit.results.map((row) => row.agentId.toString()), ids)
    assert.equal(audit.auditEvidencePaths.length, ids.length)
    assert.equal(audit.evidenceHash, canonicalHashBytes32(audit.evidence))
  }
  assert.deepEqual(chunks.map((chunk) => chunk.audit.evidence.billingChunk), [{ chunk: 1, chunkCount: 2 }, { chunk: 2, chunkCount: 2 }])
  for (const field of ['key', 'evidencePath', 'evidenceHash'] as const) assert.equal(new Set(chunks.map((chunk) => chunk.audit[field])).size, 2, field)
  assert.equal(new Set(chunks.flatMap((chunk) => chunk.results.map((row) => row.agentId))).size, total)
  // An audit that fits is left as it is.
  const one = await prepare([clean('7')])
  assert.equal(splitBillingAudit(one.audit!, one.results)[0]!.audit, one.audit)
})

test('chunks also keep to the files one upload takes: each row\'s evidence files and references, the reference exchanges and the audit\'s own two', async () => {
  const files = (audit: PreparedModelAudit) => 2 + new Set([
    ...audit.auditEvidencePaths, ...audit.references.map((entry) => entry.path), ...audit.referenceEvidence.map((entry) => entry.path),
  ]).size
  const prepared = await prepare(Array.from({ length: 100 }, (_, index) => clean(String(1_000 + index))))
  const audit = { ...prepared.audit!, referenceEvidence: ['a', 'b', 'c'].map((name) => ({ sourcePath: name, path: `/evidence/run/reference-evidence/${name}.json` })) }
  // Every row has an audit file and a reference of its own: 100 rows are 205 files, over the 150 of one upload.
  assert.equal(files(audit), 205)
  const chunks = splitBillingAudit(audit, prepared.results, { maxFiles: PINATA_MAX_MULTIPART_FILES })
  assert.deepEqual(chunks.map((chunk) => chunk.results.length), [72, 28])
  for (const chunk of chunks) assert.ok(files(chunk.audit) <= PINATA_MAX_MULTIPART_FILES, String(files(chunk.audit)))
  assert.deepEqual(chunks.flatMap((chunk) => chunk.results.map((row) => row.agentId)), prepared.results.map((row) => row.agentId))
  // Without a publication only the contract's limit counts, and an extra set's files count with their row.
  assert.equal(splitBillingAudit(audit, prepared.results).length, 1)
  const extension = { referenceId: 'ref-set-2', audit: { auditId: 'set-2', evidencePath: '../sellers/set-2.json', evidenceHash: '0x00' } }
  const extended = await prepare([clean('7', { extra: { extension } as unknown as Partial<ModelAuditSellerResultV1> }), clean('8')])
  assert.deepEqual(splitBillingAudit(extended.audit!, extended.results, { maxFiles: 7 }).map((chunk) => chunk.results.length), [1, 1])
  assert.equal(splitBillingAudit(extended.audit!, extended.results, { maxFiles: 8 }).length, 1)
  // A row that does not fit alone is still offered, by itself.
  assert.deepEqual(splitBillingAudit(extended.audit!, extended.results, { maxFiles: 1 }).map((chunk) => chunk.results.length), [1, 1])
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
  assert.deepEqual([sent(cleared.results), cleared.dropped], [[[7n, BILLING_VERDICT.CLEAN, 0]], []])
  assert.equal(cleared.audit!.evidence.results[0]!.confirmation?.passedCheck, 'tokens')
  const open = await prepare([{ agentId: '7', readings: readings('inconclusive'), confirming, extra }], {}, { sameCheck })
  assert.deepEqual([sent(open.results), open.dropped], [[[7n, BILLING_VERDICT.UNDETERMINED, 0]], []])
  // Made to confirm a KBF V2 report only, the same audit is a first look: its FAULT is the billing test's.
  const look = await prepare([{ agentId: '7', readings: readings('pass'), confirming: { checks: ['kbf'], reportedAt: REPORTED_AT }, extra }])
  assert.deepEqual(sent(look.results), [[7n, BILLING_VERDICT.FAULT, INPUT]])
})

test('a repeat of the billing test answers a waiting FAULT only on the bit it names', async () => {
  const REPORTED_AT = 1_000
  const OUTPUT = billingFlag(BILLING_CHECK.OUTPUT_OVERBILL)
  const confirming = { checks: ['billing' as const], reportedAt: REPORTED_AT }
  const extra = { auditedAt: REPORTED_AT + 7_200 }
  const guard = (checkFlags: number): ModuleGuards['sameCheck'] => async (_model, rows) => rows.map((row) => decide(row, [{
    auditor: PAYOUT, peerId: '0x' + '2'.repeat(40), evidenceUri: 'ipfs://example', evidenceHash: '0x00', reportedAt: REPORTED_AT, checks: ['billing'], checkFlags,
  }]))
  const repeat = (outcome: CheckReading['outcome'], billing: Row['billing'], waiting: number) => prepare(
    [{ agentId: '7', readings: [billed('billing', outcome), billed('input-overhead', 'pass')], billing, confirming, extra }], {}, { sameCheck: guard(waiting) },
  )
  const inflatedOutput = { diffFindings: ['OUTPUT_INFLATED'], findings: ['OUTPUT_INFLATED'] }
  assert.deepEqual(sent((await repeat('flag', inflatedOutput, OUTPUT)).results), [[7n, BILLING_VERDICT.FAULT, OUTPUT]])
  // Input overbilling waits: an output fault is another fault, which the contract counts by itself.
  assert.deepEqual(codes(await repeat('flag', inflatedOutput, INPUT)), [[7n, 'other-test-only']])
  // A pass whose output could not be judged clears an input fault, never an output fault.
  const hidden = { diffFindings: [], findings: [], outputUnjudged: true as const }
  assert.deepEqual(sent((await repeat('pass', hidden, INPUT)).results), [[7n, BILLING_VERDICT.CLEAN, 0]])
  assert.deepEqual(codes(await repeat('pass', hidden, OUTPUT)), [[7n, 'repeated-test-open']])
  assert.deepEqual(sent((await repeat('pass', { diffFindings: [], findings: [] }, OUTPUT)).results), [[7n, BILLING_VERDICT.CLEAN, 0]])
})

test('sendBilling names the epoch it expects and sends the prepared rows with their flags', async () => {
  const { suite, submitted } = fakeSuite()
  const { audit, results } = await prepare([fault('7')])
  await sendBilling({ suite, signer: { getAddress: async () => SELF } as never, audit: audit!, results, evidenceUri: 'ipfs://example' })
  assert.deepEqual(submitted, [{ expectedEpoch: 12n, modelHash: modelHash(MODEL), evidenceHash: audit!.evidenceHash, evidenceUri: 'ipfs://example', results }])
})

test('the last read before a send stops it once the epoch, the role or the rows have changed', async () => {
  const original = auditOf([clean('7'), fault('8')])
  const { audit, results } = await prepareBilling({ suite: fakeSuite().suite, self: SELF, audit: original })
  const again = (fake: FakeInput, allowFault?: boolean) => recheckBilling(fakeSuite(fake).suite, SELF, audit!, {
    original, results, guards: async () => ({}) as ModuleGuards, ...(allowFault === undefined ? {} : { allowFault }),
  })
  assert.equal(await again({}), null)
  assert.match((await again({ epoch: 13n }))!, /the epoch moved on to 13/)
  assert.match((await again({ canAct: false }))!, /lost its billing role/)
  assert.notEqual(await again({ reported: { verdict: BILLING_VERDICT.FAULT, flags: INPUT } }), null, 'a sibling key reported it meanwhile')
  assert.notEqual(await again({ checks: [OBSERVE, ...DEFAULT.slice(1)] }), null, 'the check lost its penalty')
  assert.notEqual(await again({}, false), null, 'its FAULT is not published')
})

test('v2-status names what raises each check bit, 0 to 4', async () => {
  const lines = await describeChecks(fakeSuite({ checks: [{ enabled: false, penaltyBps: 0 }, ...DEFAULT.slice(1)] }).suite)
  assert.deepEqual(lines.map((line) => line.split(':')[0]), [
    'bit 0 INPUT_OVERBILL', 'bit 1 OUTPUT_OVERBILL', 'bit 2 IMPOSSIBLE_CACHE', 'bit 3 CLAIM_OVERCHARGE', 'bit 4 TOKENIZER',
  ])
  assert.match(lines[0]!, /disabled/)
  assert.match(lines[3]!, /observe/)
})
