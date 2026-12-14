import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { KBF_V2_CHECK, KBF_V2_VERDICT, kbfV2CheckFlag, modelHash, type KbfV2ServiceResult, type VerificationV2Suite } from '@antseed/node/payments'
import type { CheckReading } from '../audit-checks.js'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import { describeModelChecks, prepareKbfV2, sendKbfV2 } from './kbf-v2.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const SELLER_OWNER = getAddress('0x' + '9'.repeat(40))
const MODEL = 'example-model'
const SERVICE_HASH = '0x' + 'ab'.repeat(32)
const QUESTIONS = kbfV2CheckFlag(KBF_V2_CHECK.QUESTIONS)
const TOKENIZER = kbfV2CheckFlag(KBF_V2_CHECK.TOKENIZER)
const RANDOMNESS = kbfV2CheckFlag(KBF_V2_CHECK.RANDOMNESS)
const ALL = QUESTIONS | TOKENIZER | RANDOMNESS

function fakeSuite(input: { enabled?: number; reported?: { verdict: number; checks: number } } = {}) {
  const submitted: unknown[] = []
  const suite = {
    registry: { currentEpoch: async () => 12n },
    auditorRegistry: { canActAt: async () => true, payoutOfAt: async () => SELF },
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => SELLER_OWNER),
    kbf: {
      enabledChecks: async () => input.enabled ?? ALL,
      reportRound: async () => 0n,
      reportKey: async () => '0x' + '00'.repeat(32),
      reportOf: async () => input.reported?.verdict ?? KBF_V2_VERDICT.NONE,
      reportChecksOf: async () => input.reported?.checks ?? 0,
      simulateSubmit: async (_from: string, submit: unknown) => { submitted.push(submit) },
      submitModelAudit: async () => ({ hash: '0x' + '0'.repeat(64), blockNumber: 1 }),
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite
  return { suite, submitted }
}

const reading = (check: CheckReading['check'], outcome: CheckReading['outcome']): CheckReading => ({ check, subject: 'model', outcome })

function audit(readings: CheckReading[], questions: 'SAME' | 'DIFF' | 'UNDETERMINED'): PreparedModelAudit {
  const row = { agentId: '7', peerId: '0x' + '2'.repeat(40), serviceHash: SERVICE_HASH, service: MODEL, auditedAt: 100 } as unknown as ModelAuditSellerResultV1
  return {
    key: MODEL, model: MODEL, modelHash: modelHash(MODEL), expectedEpoch: 12n,
    evidence: {
      version: 1, kind: 'antseed-verifier-model-audit-evidence', runId: 'run', epoch: '12', auditor: SELF, model: MODEL,
      modelHash: modelHash(MODEL), part: 1, partCount: 1, references: [], results: [row], excluded: [],
    } as unknown as PreparedModelAudit['evidence'],
    evidenceHash: '0x' + '00'.repeat(32), evidencePath: '/evidence/x.json', results: [], references: [], auditEvidencePaths: [], referenceEvidence: [],
    readings: { [resultTimeKey(7n, SERVICE_HASH)]: { readings, questions, confirming: null, billing: null } },
  }
}

test('a KBF V2 DIFF names the check of every model test that flagged it', async () => {
  const { suite } = fakeSuite()
  const prepared = await prepareKbfV2({ suite, self: SELF, audit: audit([reading('kbf', 'flag'), reading('tokens', 'pass'), reading('flips', 'flag')], 'DIFF') })
  assert.deepEqual(prepared.results.map((r) => [r.verdict, r.checks]), [[KBF_V2_VERDICT.DIFF, QUESTIONS | RANDOMNESS]])
})

test('a KBF V2 SAME names no check', async () => {
  const { suite } = fakeSuite()
  const prepared = await prepareKbfV2({ suite, self: SELF, audit: audit([reading('kbf', 'pass'), reading('tokens', 'pass'), reading('flips', 'pass')], 'SAME') })
  assert.deepEqual(prepared.results.map((r) => [r.verdict, r.checks]), [[KBF_V2_VERDICT.SAME, 0]])
})

test('a model test whose check is disabled on chain does not count', async () => {
  // Only the tokenizer flagged, and the owner turned it off: the questions' SAME stands.
  const { suite } = fakeSuite({ enabled: QUESTIONS | RANDOMNESS })
  const prepared = await prepareKbfV2({ suite, self: SELF, audit: audit([reading('kbf', 'pass'), reading('tokens', 'flag'), reading('flips', 'pass')], 'SAME') })
  assert.deepEqual(prepared.results.map((r) => [r.verdict, r.checks]), [[KBF_V2_VERDICT.SAME, 0]])
})

test('the same verdict on other checks goes out again, the same verdict and checks does not', async () => {
  const readings = [reading('kbf', 'flag'), reading('tokens', 'flag')]
  const other = await prepareKbfV2({ suite: fakeSuite({ reported: { verdict: KBF_V2_VERDICT.DIFF, checks: QUESTIONS } }).suite, self: SELF, audit: audit(readings, 'DIFF') })
  assert.deepEqual(other.results.map((r) => r.checks), [QUESTIONS | TOKENIZER])
  const same = await prepareKbfV2({ suite: fakeSuite({ reported: { verdict: KBF_V2_VERDICT.DIFF, checks: QUESTIONS | TOKENIZER } }).suite, self: SELF, audit: audit(readings, 'DIFF') })
  assert.deepEqual(same.results, [])
  assert.match(same.dropped[0]!.reason, /already reported DIFF this round/)
})

test('sendKbfV2 sends the prepared rows with their checks', async () => {
  const { suite, submitted } = fakeSuite()
  const results: KbfV2ServiceResult[] = [{ agentId: 7n, serviceHash: SERVICE_HASH, verdict: KBF_V2_VERDICT.DIFF, checks: TOKENIZER }]
  const signer = { getAddress: async () => SELF } as never
  await sendKbfV2({ suite, signer, audit: audit([], 'DIFF'), results, evidenceUri: 'ipfs://example' })
  assert.deepEqual((submitted[0] as { results: KbfV2ServiceResult[] }).results, results)
})

test('v2-status lists each model check on or off', async () => {
  const lines = await describeModelChecks(fakeSuite({ enabled: QUESTIONS | RANDOMNESS }).suite)
  assert.deepEqual(lines, [
    'bit 0 the questions (kbf): on',
    'bit 1 the token-count pre-check (tokens): off',
    'bit 2 the randomness check (flips): on',
  ])
})

test('v2-status also lists an enabled check this verifier has no test for', async () => {
  const lines = await describeModelChecks(fakeSuite({ enabled: QUESTIONS | (1 << 5) | (1 << 15) }).suite)
  assert.deepEqual(lines, [
    'bit 0 the questions (kbf): on',
    'bit 1 the token-count pre-check (tokens): off',
    'bit 2 the randomness check (flips): off',
    'bit 5: on, no test in this verifier yet',
    'bit 15: on, no test in this verifier yet',
  ])
})
