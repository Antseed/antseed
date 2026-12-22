import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { KBF_V2_CHECK, VERIFIER_VERDICT, kbfV2CheckFlag, modelHash, type KbfV2ServiceResult, type VerificationV2Suite } from '@antseed/node/payments'
import type { CheckReading } from '../audit-checks.js'
import { partitionAuditResults, resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import { describeModelChecks, prepareKbfV2, recheckKbfV2, sendKbfV2 } from './kbf-v2.js'
import type { ModuleGuards } from './v2-common.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const SELLER_OWNER = getAddress('0x' + '9'.repeat(40))
const MODEL = 'example-model'
const SERVICE_HASH = '0x' + 'ab'.repeat(32)
const QUESTIONS = kbfV2CheckFlag(KBF_V2_CHECK.QUESTIONS)
const RANDOMNESS = kbfV2CheckFlag(KBF_V2_CHECK.RANDOMNESS)
const PAYOUT = getAddress('0x' + '5'.repeat(40))

/** `reported`: the report of `reportedBy` (the payout address) this round. `owner`: the seller's agent owner. */
function fakeSuite(input: {
  reported?: { verdict: number; checks: number }; payout?: string; reportedBy?: string; owner?: string; canAct?: boolean; epoch?: bigint
  serviceStatus?: { verdict: number; diffChecks: number; validUntilEpoch: bigint }
} = {}) {
  const submitted: unknown[] = []
  const payout = input.payout ?? SELF
  const reportFor = (reporter: string) => (reporter === (input.reportedBy ?? payout) ? input.reported : undefined)
  const suite = {
    registry: { currentEpoch: async () => input.epoch ?? 12n },
    auditorRegistry: { canActAt: async () => input.canAct ?? true, payoutOfAt: async () => payout },
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => input.owner ?? SELLER_OWNER),
    kbf: {
      reportRound: async () => 0n,
      reportKey: async () => '0x' + '00'.repeat(32),
      serviceStatus: async () => ({
        modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.NONE, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n, diffChecks: 0,
        ...input.serviceStatus,
      }),
      reportOf: async (_key: string, reporter: string) => reportFor(reporter)?.verdict ?? VERIFIER_VERDICT.NONE,
      reportChecksOf: async (_key: string, reporter: string) => reportFor(reporter)?.checks ?? 0,
      simulateSubmit: async (_from: string, submit: unknown) => { submitted.push(submit) },
      submitModelAudit: async () => ({ hash: '0x' + '0'.repeat(64), blockNumber: 1 }),
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite
  return { suite, submitted }
}

type Verdict = 'SAME' | 'DIFF' | 'UNDETERMINED'
const reading = (check: CheckReading['check'], outcome: CheckReading['outcome']): CheckReading => ({ check, subject: 'model', outcome })

interface Row { agentId: string; serviceHash?: string; readings: CheckReading[]; questions: Verdict; extra?: Partial<ModelAuditSellerResultV1> }

/** One model audit as `prepareModelAudits` builds it: each row on its own reference, with its own audit file. */
function auditOf(rows: Row[]): PreparedModelAudit {
  const results = rows.map(({ agentId, serviceHash = SERVICE_HASH, questions, extra }) => ({
    agentId, peerId: '0x' + '2'.repeat(40), serviceHash, service: `${MODEL}-${serviceHash.slice(2, 4)}`, verdict: questions, auditedAt: 100, referenceId: `ref-${agentId}`,
    audit: { auditId: agentId, evidencePath: `../sellers/${agentId}.json`, evidenceHash: '0x00' }, ...extra,
  })) as unknown as ModelAuditSellerResultV1[]
  const sets = results.flatMap((row) => [row, row.extension, row.extension2].filter((set) => set !== undefined))
  const referenceIds = [...new Set(sets.map((set) => set.referenceId))]
  const rules = [...new Set(results.flatMap((row) => row.decisionRule ?? []))].map((id) => ({ id }))
  const keys = rows.map((row) => resultTimeKey(row.agentId, row.serviceHash ?? SERVICE_HASH))
  const evidence = {
    version: 1, kind: 'antseed-verifier-model-audit-evidence', runId: 'run', epoch: '12', auditor: SELF, model: MODEL,
    modelHash: modelHash(MODEL), part: 1, partCount: 1, references: referenceIds.map((referenceId) => ({ referenceId })),
    ...(rules.length === 1 ? { extensionRule: rules[0] } : {}), ...(rules.length > 0 ? { extensionRules: rules } : {}), results, excluded: [],
  } as unknown as PreparedModelAudit['evidence']
  return {
    key: MODEL, model: MODEL, modelHash: modelHash(MODEL), expectedEpoch: 12n, evidence,
    evidenceHash: canonicalHashBytes32(evidence), evidencePath: '/evidence/run/x.evidence.json', results: [],
    references: referenceIds.map((referenceId) => ({ path: `/evidence/run/references/${referenceId}.json`, reference: { referenceId } })) as unknown as PreparedModelAudit['references'],
    auditEvidencePaths: sets.map((set) => `/evidence/sellers/${set.audit.evidencePath.split('/').at(-1)}`), referenceEvidence: [],
    auditedAt: Object.fromEntries(keys.map((key) => [key, 100])),
    readings: Object.fromEntries(rows.map((row, index) => [keys[index]!, { readings: row.readings, questions: row.questions, confirming: null }])),
  }
}

const audit = (readings: CheckReading[], questions: Verdict): PreparedModelAudit => auditOf([{ agentId: '7', readings, questions }])
const same = (agentId: string, extra: Partial<Row> = {}): Row => ({ agentId, readings: [reading('kbf', 'pass')], questions: 'SAME', ...extra })
const diff = (agentId: string, extra: Partial<Row> = {}): Row => ({ agentId, readings: [reading('kbf', 'flag')], questions: 'DIFF', ...extra })

test('a KBF V2 DIFF names the check of every model test that flagged it', async () => {
  const { suite } = fakeSuite()
  const prepared = await prepareKbfV2({ suite, self: SELF, audit: audit([reading('kbf', 'flag'), reading('flips', 'flag')], 'DIFF') })
  assert.deepEqual(prepared.results.map((r) => [r.verdict, r.checks]), [[VERIFIER_VERDICT.DIFF, QUESTIONS | RANDOMNESS]])
})

test('a KBF V2 SAME names no check', async () => {
  const { suite } = fakeSuite()
  const prepared = await prepareKbfV2({ suite, self: SELF, audit: audit([reading('kbf', 'pass'), reading('flips', 'pass')], 'SAME') })
  assert.deepEqual(prepared.results.map((r) => [r.verdict, r.checks]), [[VERIFIER_VERDICT.SAME, 0]])
})

test('the same verdict on other checks goes out again, the same verdict and checks does not', async () => {
  const readings = [reading('kbf', 'flag'), reading('flips', 'flag')]
  const other = await prepareKbfV2({ suite: fakeSuite({ reported: { verdict: VERIFIER_VERDICT.DIFF, checks: QUESTIONS } }).suite, self: SELF, audit: audit(readings, 'DIFF') })
  assert.deepEqual(other.results.map((r) => r.checks), [QUESTIONS | RANDOMNESS])
  const same = await prepareKbfV2({ suite: fakeSuite({ reported: { verdict: VERIFIER_VERDICT.DIFF, checks: QUESTIONS | RANDOMNESS } }).suite, self: SELF, audit: audit(readings, 'DIFF') })
  assert.deepEqual(same.results, [])
  assert.match(same.dropped[0]!.reason, /already reported DIFF this round/)
})

test('two keys with one payout: a report the sibling key sent is already on chain for this one', async () => {
  const readings = [reading('kbf', 'flag')]
  const reported = { verdict: VERIFIER_VERDICT.DIFF, checks: QUESTIONS }
  const sibling = await prepareKbfV2({ suite: fakeSuite({ payout: PAYOUT, reportedBy: PAYOUT, reported }).suite, self: SELF, audit: audit(readings, 'DIFF') })
  assert.deepEqual([sibling.audit, sibling.dropped.map((row) => row.code)], [null, ['already-on-chain']])
  // A report under the key's own address is nobody's: the contract counts the payout's.
  const other = await prepareKbfV2({ suite: fakeSuite({ payout: PAYOUT, reportedBy: SELF, reported }).suite, self: SELF, audit: audit(readings, 'DIFF') })
  assert.equal(other.results.length, 1)
})

test('a seller owned by this auditor\'s key or payout address is left out', async () => {
  for (const owner of [SELF, PAYOUT]) {
    const prepared = await prepareKbfV2({ suite: fakeSuite({ payout: PAYOUT, owner }).suite, self: SELF, audit: audit([reading('kbf', 'pass')], 'SAME') })
    assert.deepEqual(prepared.dropped.map((row) => row.code), ['self-audit'])
  }
})

test('nothing is prepared without the KBF role or for another epoch than the current one', async () => {
  const row = audit([reading('kbf', 'pass')], 'SAME')
  const noRole = await prepareKbfV2({ suite: fakeSuite({ canAct: false }).suite, self: SELF, audit: row })
  assert.match(noRole.reason!, /has no KBF role in epoch 12/)
  assert.equal(noRole.closed, undefined)
  const late = await prepareKbfV2({ suite: fakeSuite({ epoch: 13n }).suite, self: SELF, audit: row })
  assert.match(late.reason!, /takes only the current epoch \(13\); this audit is of epoch 12/)
  assert.equal(late.closed, true)
})

test('sendKbfV2 sends the prepared rows with their checks', async () => {
  const { suite, submitted } = fakeSuite()
  const results: KbfV2ServiceResult[] = [{ agentId: 7n, serviceHash: SERVICE_HASH, verdict: VERIFIER_VERDICT.DIFF, checks: RANDOMNESS }]
  const signer = { getAddress: async () => SELF } as never
  await sendKbfV2({ suite, signer, audit: audit([], 'DIFF'), results, evidenceUri: 'ipfs://example' })
  assert.deepEqual((submitted[0] as { results: KbfV2ServiceResult[] }).results, results)
})

test('v2-status names the test behind each check bit', () => {
  assert.deepEqual(describeModelChecks(), ['bit 0: the questions (kbf)', 'bit 1: the randomness check (flips)'])
})

test('an auditor without a separate payout address reports as itself', async () => {
  const reported = { verdict: VERIFIER_VERDICT.SAME, checks: 0 }
  const prepared = await prepareKbfV2({ suite: fakeSuite({ reportedBy: SELF, reported }).suite, self: SELF, audit: auditOf([same('7')]) })
  assert.deepEqual(prepared.dropped.map((row) => row.code), ['already-on-chain'])
})

test('a row left out keeps nothing in the evidence, its references, its audit files or its audit time', async () => {
  const extension = (agentId: string, rule: string, set: number) => ({
    rule, referenceId: `ref-${agentId}-${set}`, audit: { auditId: `${agentId}-${set}`, evidencePath: `../sellers/${agentId}-${set}.json`, evidenceHash: '0x00' },
  })
  const closeCall = (agentId: string, rule: string) => ({
    decisionRule: rule, extension: extension(agentId, rule, 1), extension2: extension(agentId, rule, 2),
  }) as unknown as Partial<ModelAuditSellerResultV1>
  const original = auditOf([same('7', { extra: closeCall('7', 'rule-a') }), same('8', { extra: closeCall('8', 'rule-b') })])
  const before = structuredClone(original)
  const dropping = (agentId: bigint) => prepareKbfV2({
    suite: fakeSuite().suite, self: SELF, audit: original,
    thirdOpinion: async (_model, rows) => rows.map((row) => (row.agentId === agentId ? 'judged by another auditor' : null)),
  })
  const only7 = (await dropping(8n)).audit!
  assert.deepEqual(only7.evidence.results.map((row) => row.agentId), ['7'])
  assert.equal(only7.results.length, only7.evidence.results.length)
  assert.deepEqual(only7.evidence.references.map((entry) => entry.referenceId), ['ref-7', 'ref-7-1', 'ref-7-2'])
  assert.deepEqual(only7.references.map((entry) => entry.reference.referenceId), ['ref-7', 'ref-7-1', 'ref-7-2'])
  assert.deepEqual(only7.auditEvidencePaths, ['/evidence/sellers/7.json', '/evidence/sellers/7-1.json', '/evidence/sellers/7-2.json'])
  assert.deepEqual(Object.keys(only7.auditedAt!), [resultTimeKey(7n, SERVICE_HASH)])
  assert.deepEqual([only7.evidence.extensionRule?.id, only7.evidence.extensionRules?.map((rule) => rule.id)], ['rule-a', ['rule-a']])
  // Other evidence, in a file of its own beside the original: the relative paths stay valid, and nothing is overwritten.
  assert.equal(only7.evidenceHash, canonicalHashBytes32(only7.evidence))
  const only8 = (await dropping(7n)).audit!
  assert.equal(new Set([original, only7, only8].map((entry) => entry.evidenceHash)).size, 3)
  assert.equal(new Set([original, only7, only8].map((entry) => entry.evidencePath)).size, 3)
  assert.ok([only7, only8].every((entry) => entry.evidencePath.startsWith('/evidence/run/x.kbf-')))
  assert.deepEqual(original, before, 'the prepared audit itself is left as it was')
  // Nothing left out: the evidence is the prepared one, in its own file.
  const all = (await dropping(9n)).audit!
  assert.deepEqual([all.evidenceHash, all.evidencePath], [original.evidenceHash, original.evidencePath])
})

test('close-call rules leave the evidence with the last row decided by one', async () => {
  const original = auditOf([same('7'), same('8', { extra: { decisionRule: 'rule-a' } as unknown as Partial<ModelAuditSellerResultV1> })])
  const prepared = await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: original, diffHold: async (_model, rows) => rows.map((row) => (row.agentId === 8n ? 'held' : null)) })
  assert.equal('extensionRule' in prepared.audit!.evidence || 'extensionRules' in prepared.audit!.evidence, false)
})

test('a stored confirmation stays without a same-check, and the same-check decides it again', async () => {
  const confirmation = { auditor: PAYOUT, firstChecks: ['kbf'] } as unknown as NonNullable<ModelAuditSellerResultV1['confirmation']>
  const original = auditOf([diff('7', { extra: { confirmation } })])
  const stored = async (guards: Partial<Parameters<typeof prepareKbfV2>[0]>) => (
    (await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: original, ...guards })).audit!.evidence.results[0]!
  )
  assert.deepEqual((await stored({})).confirmation, confirmation)
  assert.equal('confirmation' in await stored({ sameCheck: async () => [null] }), false)
  const now = { ...confirmation, reportedAt: 5 }
  assert.deepEqual((await stored({ sameCheck: async () => [{ kind: 'send', confirmation: now }] })).confirmation, now)
})

test('without a publication only the DIFFs are held: the SAMEs of the model go out', async () => {
  // Agent 9 is a DIFF by the token-count pre-check alone: a SAME for KBF V2.
  const original = auditOf([same('7'), diff('8'), same('9', { readings: [reading('tokens', 'flag'), reading('kbf', 'pass')], extra: { verdict: 'DIFF' } })])
  const prepared = await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: original, allowDiff: false })
  assert.deepEqual(prepared.results.map((row) => [row.agentId, row.verdict]), [[7n, VERIFIER_VERDICT.SAME], [9n, VERIFIER_VERDICT.SAME]])
  assert.deepEqual(prepared.dropped.map((row) => [row.agentId, row.code, row.held]), [[8n, 'unpublished-diff', true]])
  assert.deepEqual(prepared.audit!.evidence.results.map((row) => row.agentId), ['7', '9'])
  assert.equal((await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: original })).results.length, 3, 'a DIFF is allowed by default')
  // The last read before the send holds it the same way.
  const again = { original, results: prepared.results, guards: async () => ({}) as ModuleGuards }
  assert.equal(await recheckKbfV2(fakeSuite().suite, SELF, prepared.audit!, { ...again, allowDiff: false }), null)
  // A DIFF already on chain is dropped as already-on-chain, not falsely held as unpublished-diff.
  const alreadyDiff = await prepareKbfV2({
    suite: fakeSuite({ reported: { verdict: VERIFIER_VERDICT.DIFF, checks: 1 } }).suite,
    self: SELF, audit: auditOf([diff('8')]), allowDiff: false,
  })
  assert.deepEqual(alreadyDiff.dropped.map((row) => [row.agentId, row.code, row.held]), [[8n, 'already-on-chain', undefined]])
})

test('a seller gets one SAME per model by the model\'s verdict, also for a service another test flagged', async () => {
  const [low, high] = ['0x' + '0a'.repeat(32), '0x' + '0b'.repeat(32)] as [string, string]
  const flagged = (serviceHash: string, check: 'tokens' | 'output-echo') => same('7', {
    serviceHash, readings: [reading(check, 'flag'), reading('kbf', 'pass')], extra: { verdict: 'DIFF' },
  })
  const sent = async (rows: Row[], reported?: { verdict: number; checks: number }) => {
    const prepared = await prepareKbfV2({ suite: fakeSuite(reported ? { reported } : {}).suite, self: SELF, audit: auditOf(rows) })
    return { sent: prepared.results.map((row) => [row.agentId, row.serviceHash]), dropped: prepared.dropped.map((row) => [row.serviceHash, row.code]) }
  }
  // Whichever of them another test flagged, the lowest service hash is the one, as in `prepareModelAudits`.
  for (const rows of [[same('7', { serviceHash: low }), flagged(high, 'tokens')], [flagged(low, 'output-echo'), same('7', { serviceHash: high })]]) {
    assert.deepEqual(await sent(rows), { sent: [[7n, low]], dropped: [[high, 'one-same-per-seller']] })
  }
  // Once it is on chain, its sibling is never sent in its place.
  assert.deepEqual((await sent([same('7', { serviceHash: low }), flagged(high, 'tokens')], { verdict: VERIFIER_VERDICT.SAME, checks: 0 })).sent, [])
  // Another seller's SAME, and the same seller's DIFF on another service, are theirs.
  assert.deepEqual((await sent([same('7', { serviceHash: low }), diff('7', { serviceHash: high }), same('8', { serviceHash: high })])).sent, [[7n, low], [7n, high], [8n, high]])
})

test('a tokenizer-only DIFF whose questions failed on the auditor side is dropped rather than projected to UNDETERMINED', async () => {
  const auditorFailure = { code: 'payment_lock_timeout', summary: 'Lock confirmation timed out', source: 'buyer', retryable: true }
  const row: Row = {
    agentId: '7',
    readings: [reading('tokens', 'flag'), reading('kbf', 'inconclusive')],
    questions: 'UNDETERMINED',
    extra: { verdict: 'DIFF', outcomeReason: auditorFailure } as unknown as Partial<ModelAuditSellerResultV1>,
  }
  const prepared = await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: auditOf([row]) })
  assert.equal(prepared.audit, null)
  assert.deepEqual(prepared.results, [])
  assert.deepEqual(prepared.dropped.map((entry) => [entry.agentId, entry.code]), [[7n, 'auditor-caused-undetermined']])
})

test('a SAME confirmation that passed only randomness never clears a live questions DIFF on-chain', async () => {
  const liveQuestionsDiff = { verdict: VERIFIER_VERDICT.DIFF, diffChecks: QUESTIONS, validUntilEpoch: 14n }
  // Confirmation repeated only `flips` and passed it (`verdictOf` yields SAME), without passing `kbf`.
  const flipsOnlyPass: Row = {
    agentId: '7',
    readings: [reading('flips', 'pass'), reading('kbf', 'inconclusive')],
    questions: 'UNDETERMINED',
  }
  const audit = auditOf([flipsOnlyPass])
  audit.readings![resultTimeKey('7', SERVICE_HASH)]!.confirming = ['flips']
  const blocked = await prepareKbfV2({
    suite: fakeSuite({ serviceStatus: liveQuestionsDiff }).suite,
    self: SELF,
    audit,
  })
  assert.equal(blocked.audit, null)
  assert.deepEqual(blocked.results, [])
  assert.deepEqual(blocked.dropped.map((entry) => [entry.agentId, entry.code]), [[7n, 'live-diff-check-not-cleared']])

  // Once `kbf` itself passes, SAME is allowed to replace the live questions DIFF.
  const kbfPass: Row = {
    agentId: '7',
    readings: [reading('flips', 'pass'), reading('kbf', 'pass')],
    questions: 'SAME',
  }
  const allowed = await prepareKbfV2({
    suite: fakeSuite({ serviceStatus: liveQuestionsDiff }).suite,
    self: SELF,
    audit: auditOf([kbfPass]),
  })
  assert.deepEqual(allowed.results.map((entry) => [entry.agentId, entry.verdict]), [[7n, VERIFIER_VERDICT.SAME]])
})

test('SAME winner is selected after eligibility checks so an ineligible lower-hash SAME never blocks a publishable SAME', async () => {
  const [low, high] = ['0x' + '0a'.repeat(32), '0x' + '0b'.repeat(32)] as [string, string]
  const original = auditOf([same('7', { serviceHash: low }), same('7', { serviceHash: high })])

  // Lower-hash service blocked by diffHold -> higher-hash SAME must win and be submitted.
  const viaDiffHold = await prepareKbfV2({
    suite: fakeSuite().suite,
    self: SELF,
    audit: original,
    diffHold: async (_model, rows) => rows.map((row) => (row.serviceHash === low ? 'recent DIFF holds' : null)),
  })
  assert.deepEqual(viaDiffHold.results.map((entry) => [entry.agentId, entry.serviceHash, entry.verdict]), [[7n, high, VERIFIER_VERDICT.SAME]])
  assert.deepEqual(viaDiffHold.dropped.map((entry) => [entry.serviceHash, entry.code]), [[low, 'diff-hold']])

  // Lower-hash service blocked by sameCheck hold -> higher-hash SAME must win and be submitted.
  const viaSameCheckHold = await prepareKbfV2({
    suite: fakeSuite().suite,
    self: SELF,
    audit: original,
    sameCheck: async (_model, rows) => rows.map((row) => (row.serviceHash === low ? { kind: 'hold', reason: 'unreadable' } : null)),
  })
  assert.deepEqual(viaSameCheckHold.results.map((entry) => [entry.agentId, entry.serviceHash, entry.verdict]), [[7n, high, VERIFIER_VERDICT.SAME]])
  assert.deepEqual(viaSameCheckHold.dropped.map((entry) => [entry.serviceHash, entry.code]), [[low, 'confirmation-hold']])

  // Lower-hash service blocked by live-diff-check-not-cleared -> higher-hash SAME must win and be submitted.
  const flipsOnlyLow: Row = { agentId: '7', serviceHash: low, readings: [reading('flips', 'pass'), reading('kbf', 'inconclusive')], questions: 'UNDETERMINED' }
  const partialDiffAudit = auditOf([flipsOnlyLow, same('7', { serviceHash: high })])
  partialDiffAudit.readings![resultTimeKey('7', low)]!.confirming = ['flips']
  const { suite: partialSuite } = fakeSuite()
  ;(partialSuite.kbf as unknown as { serviceStatus: (id: bigint, hash: string) => Promise<unknown> }).serviceStatus = async (_id, hash) => (
    hash === low
      ? { modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.DIFF, epoch: 12n, validUntilEpoch: 14n, updatedAt: 1n, diffChecks: QUESTIONS }
      : { modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.NONE, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n, diffChecks: 0 }
  )
  const viaLiveDiff = await prepareKbfV2({ suite: partialSuite, self: SELF, audit: partialDiffAudit })
  assert.deepEqual(viaLiveDiff.results.map((entry) => [entry.agentId, entry.serviceHash, entry.verdict]), [[7n, high, VERIFIER_VERDICT.SAME]])
  assert.deepEqual(viaLiveDiff.dropped.map((entry) => [entry.serviceHash, entry.code]), [[low, 'live-diff-check-not-cleared']])
})

test('published evidence records the projected KBF V2 verdict rather than a stale local verdict', async () => {
  // Local evidence says SAME (e.g. tokenizer-only confirmation) while KBF V2 projects to DIFF.
  const staleSame = auditOf([diff('7', { extra: { verdict: 'SAME' } })])
  const preparedDiff = await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: staleSame })
  assert.equal(preparedDiff.results[0]!.verdict, VERIFIER_VERDICT.DIFF)
  assert.equal(preparedDiff.audit!.evidence.results[0]!.verdict, 'DIFF')
  assert.equal(preparedDiff.audit!.evidence.results[0]!.localVerdict, 'SAME')

  // Local evidence says DIFF (tokenizer-only) while KBF V2 projects to SAME.
  const tokenizerOnly = auditOf([same('8', { readings: [reading('tokens', 'flag'), reading('kbf', 'pass')], extra: { verdict: 'DIFF' } })])
  const preparedSame = await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: tokenizerOnly })
  assert.equal(preparedSame.results[0]!.verdict, VERIFIER_VERDICT.SAME)
  assert.equal(preparedSame.audit!.evidence.results[0]!.verdict, 'SAME')
  assert.equal(preparedSame.audit!.evidence.results[0]!.localVerdict, 'DIFF')
})

test('at most one eligible SAME per seller is submitted across batch boundaries', async () => {
  const [low, high] = ['0x' + '0a'.repeat(32), '0x' + '0b'.repeat(32)] as [string, string]
  // 1. partitionAuditResults keeps a seller's aliases together instead of splitting them across a maxResults boundary.
  const rows = [
    { agentId: 1n, serviceHash: low },
    { agentId: 2n, serviceHash: low },
    { agentId: 2n, serviceHash: high },
    { agentId: 3n, serviceHash: low },
  ]
  const slices = partitionAuditResults(rows, 2)
  assert.deepEqual(
    slices.map((slice) => slice.map((entry) => [entry.agentId, entry.serviceHash])),
    [
      [[1n, low]],
      [[2n, low], [2n, high]],
      [[3n, low]],
    ],
    'agent 2 aliases stay in the same batch rather than straddling indices 1 and 2',
  )

  // 2. Even if a seller's SAME aliases span two separate parts, claimedSameAgents from part 1 drops part 2's SAME.
  const part1 = auditOf([same('7', { serviceHash: low })])
  const part2 = auditOf([same('7', { serviceHash: high }), same('8', { serviceHash: high })])
  const first = await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: part1 })
  assert.deepEqual(first.results.map((entry) => [entry.agentId, entry.serviceHash]), [[7n, low]])

  const claimed = new Map<bigint, { serviceHash: string; service: string }>([[7n, { serviceHash: low, service: MODEL }]])
  const second = await prepareKbfV2({ suite: fakeSuite().suite, self: SELF, audit: part2, claimedSameAgents: claimed })
  assert.deepEqual(second.results.map((entry) => [entry.agentId, entry.serviceHash]), [[8n, high]])
  assert.deepEqual(second.dropped.map((entry) => [entry.agentId, entry.serviceHash, entry.code]), [[7n, high, 'one-same-per-seller']])

  // Pre-send recheck preserves the cross-batch SAME exclusion as well.
  const recheckErr = await recheckKbfV2(fakeSuite().suite, SELF, second.audit!, {
    original: part2,
    results: second.results,
    claimedSameAgents: claimed,
    guards: async () => ({}) as ModuleGuards,
  })
  assert.equal(recheckErr, null)
})

test('an already-recorded higher-hash SAME blocks a newly eligible lower-hash alias and carries across split-batch retries', async () => {
  const [low, high] = ['0x' + '0a'.repeat(32), '0x' + '0b'.repeat(32)] as [string, string]
  const bothAliases = auditOf([same('7', { serviceHash: low }), same('7', { serviceHash: high })])

  // 1. Only the higher-hash alias is already reported on-chain this round; the lower-hash alias became eligible later.
  const { suite: reportedHighSuite } = fakeSuite()
  ;(reportedHighSuite.kbf as unknown as { reportKey: (_e: bigint, _a: bigint, svc: string) => Promise<string> }).reportKey = async (_e, _a, svc) => svc
  ;(reportedHighSuite.kbf as unknown as { reportOf: (key: string) => Promise<number> }).reportOf = async (key) => (
    key === high ? VERIFIER_VERDICT.SAME : VERIFIER_VERDICT.NONE
  )
  const blockedLow = await prepareKbfV2({ suite: reportedHighSuite, self: SELF, audit: bothAliases })
  assert.equal(blockedLow.audit, null)
  assert.deepEqual(blockedLow.results, [])
  assert.deepEqual(
    blockedLow.dropped.map((entry) => [entry.serviceHash, entry.code]),
    [[high, 'already-on-chain'], [low, 'one-same-per-seller']],
  )
  assert.equal(blockedLow.sameClaims.get(7n)?.serviceHash, high)

  // 2. Only the higher-hash alias has a live SAME from an earlier epoch; re-auditing renews `high` and drops `low`.
  const { suite: liveHighSuite } = fakeSuite()
  ;(liveHighSuite.kbf as unknown as { serviceStatus: (_id: bigint, hash: string) => Promise<unknown> }).serviceStatus = async (_id, hash) => (
    hash === high
      ? { modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.SAME, epoch: 11n, validUntilEpoch: 13n, updatedAt: 1n, diffChecks: 0 }
      : { modelHash: modelHash(MODEL), verdict: VERIFIER_VERDICT.NONE, epoch: 0n, validUntilEpoch: 0n, updatedAt: 0n, diffChecks: 0 }
  )
  const renewHighOnly = await prepareKbfV2({ suite: liveHighSuite, self: SELF, audit: bothAliases })
  assert.deepEqual(renewHighOnly.results.map((entry) => [entry.agentId, entry.serviceHash, entry.verdict]), [[7n, high, VERIFIER_VERDICT.SAME]])
  assert.deepEqual(renewHighOnly.dropped.map((entry) => [entry.serviceHash, entry.code]), [[low, 'one-same-per-seller']])

  // 3. Split-batch retry: part 1 mined on-chain (`audit === null`), yet `sameClaims` still reserves agent 7 for part 2.
  const part1Mined = await prepareKbfV2({
    suite: fakeSuite({ reported: { verdict: VERIFIER_VERDICT.SAME, checks: 0 } }).suite,
    self: SELF,
    audit: auditOf([same('7', { serviceHash: high })]),
  })
  assert.equal(part1Mined.audit, null)
  assert.equal(part1Mined.sameClaims.get(7n)?.serviceHash, high)
  const part2Retry = await prepareKbfV2({
    suite: fakeSuite().suite,
    self: SELF,
    audit: auditOf([same('7', { serviceHash: low }), same('8', { serviceHash: low })]),
    claimedSameAgents: part1Mined.sameClaims,
  })
  assert.deepEqual(part2Retry.results.map((entry) => [entry.agentId, entry.serviceHash]), [[8n, low]])
  assert.deepEqual(part2Retry.dropped.map((entry) => [entry.agentId, entry.serviceHash, entry.code]), [[7n, low, 'one-same-per-seller']])
})
