import { AUDIT_TEST_COUNTS } from './audit-test-counts.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import test from 'node:test'
import { Wallet, keccak256 } from 'ethers'
import { canonicalHashBytes32, canonicalJsonStringify } from '@antseed/fingerprints'
import { transformRequest } from '@antseed/api-adapter'
import { bytesToHex, decodeHttpRequest, encodeHttpRequest, encodeResponseAuthSigningPayload, signData, type SerializedHttpRequest } from '@antseed/node'
import { INTEGRITY_CHECK, INTEGRITY_VERDICT, VERIFIER_VERDICT, integrityFlag, serviceHash, verifierVerdict, type ModelAuditedEvent, type VerifierVerdict } from '@antseed/node/payments'
import { AUDIT_CHECK_IDS, assertSellerSignatures, flaggingChecks, passedChecks, scopeConfirmation, validateStoredChecks, type AuditCheckId } from './audit-checks.js'
import { ConcurrencyLimiter } from './audit-concurrency.js'
import { prepareAuditPublication } from './ipfs-publication.js'
import { modelAuditUpstreams, prepareModelAudits, writeModelAuditEvidence, type ModelAuditSellerResultV1, type PreparedModelAudit } from './model-audit.js'
import { FIXTURE_CONFIG, peerIdOf, referenceFixture, signedBilling, signedInputOverhead, writeSignedAuditRun, type FixtureAudit } from './model-audit-fixtures.test-support.js'
import {
  CONFIRMATION_MIN_DELAY_SECONDS,
  attachFirstFlags,
  decide,
  sameCheckFilter,
  waitingDiffs,
  type FirstFlag,
  type PublishedFlagReader,
  type SameCheckCandidate,
} from './same-check.js'
import { sellerSignatureProblem, type StoredSignedAnswer } from './seller-signature.js'
import type { ReportEvent } from './pending-confirmations.js'
import { MOCK_PRICES, mockBuyerProxy, mockReferenceAsk, type MockSellerBehaviour } from './methods/billing/billing.test-support.js'
import { judgeBillingCanary } from './methods/billing/billing-judge.js'
import { billingCanaryInput, createBillingScreen, measureBillingReference, validateBilling, type BillingV1 } from './methods/billing/billing.js'
import { INPUT_OVERHEAD_RULE, inputOverheadCrowd, inputOverheadCrowdObjection, validateInputOverhead, type InputOverheadV1 } from './methods/input-overhead/input-overhead.js'
import { billingCheckFlags, modelCheckFlag, raisedBillingFlags } from './publish/projection.js'
import { guardRows, pruneAuditToKept, recheckRows, rowAuditedAt, sameCheckCandidate, type GuardedRow } from './publish/v2-common.js'

const randomWallet = (): Wallet => new Wallet(Wallet.createRandom().privateKey)
const first = randomWallet()
const second = randomWallet()
const sellers = [randomWallet(), randomWallet(), randomWallet(), randomWallet()]
const MODEL = 'model-a'
const CID = 'bafytestfirstauditor'
const TX = `0x${'ab'.repeat(32)}`
/** The first report's block time; every fixture audit is made well over an hour after it. */
const REPORTED_AT = Date.parse('2026-10-07T00:10:00.000Z') / 1_000
/** When the second auditor's fixture audits were made: more than an hour after the first report. */
const CONFIRMED_AT = '2026-10-07T01:30:00.000Z'

const fixture = (agentId: string, verdict: FixtureAudit['verdict'], tokenizerMismatch = false): FixtureAudit => ({
  agentId, seller: sellers[Number(agentId) - 1]!, model: MODEL, service: MODEL, verdict, ...(tokenizerMismatch ? { tokenizerMismatch } : {}),
})

async function prepare(directory: string, auditor: Wallet, runId: string, audits: FixtureAudit[], options: {
  sameCheck?: Parameters<typeof prepareModelAudits>[0]['sameCheck']
  unpublishedDiffs?: string
} = {}) {
  const evidenceDir = join(directory, runId, 'evidence')
  const banksDir = join(directory, runId, 'banks')
  const manifest = await writeSignedAuditRun({ evidenceDir, banksDir, runId, epoch: '7', auditor, audits, ...(auditor === second ? { completedAt: CONFIRMED_AT } : {}) })
  const prepared = await prepareModelAudits({
    evidenceDir, banksDir, manifest, auditor: auditor.address,
    resolveAgentOwner: async () => randomWallet().address,
    config: FIXTURE_CONFIG,
    ...options,
  })
  return { evidenceDir, prepared }
}

/** The first auditor's audit as IPFS serves it: the files `verifier submit` would pin, keyed by path. */
async function publish(evidenceDir: string, audit: PreparedModelAudit): Promise<Map<string, string>> {
  await writeModelAuditEvidence(audit)
  const packaged = await prepareAuditPublication({
    evidenceDir,
    runId: 'first',
    model: audit.key,
    evidenceHash: audit.evidenceHash,
    evidencePath: audit.evidencePath,
    evidenceBytes: new TextEncoder().encode(canonicalJsonStringify(audit.evidence)),
    referencePaths: audit.references.map((reference) => reference.path),
    auditEvidencePaths: audit.auditEvidencePaths,
    referenceEvidencePaths: audit.referenceEvidence.map((entry) => entry.path),
    upstreams: modelAuditUpstreams(audit),
  })
  return new Map(packaged.files.map((file) => [file.path, Buffer.from(file.bytes).toString('utf8')]))
}

let currentModelHash = ''

function reader(files: Map<string, string>, evidenceHash: string, overrides: Partial<ModelAuditedEvent> = {}): PublishedFlagReader & { fetched: string[]; readFrom: number[] } {
  const fetched: string[] = []
  const readFrom: number[] = []
  return {
    fetched,
    readFrom,
    async modelAudits(_filter, fromBlock) {
      readFrom.push(fromBlock)
      return [{
        modelHash: currentModelHash, auditor: first.address, epoch: 7n, evidenceHash,
        evidenceUri: `ipfs://${CID}`, resultCount: 3, blockNumber: 10, logIndex: 0, transactionHash: TX,
        ...overrides,
      }]
    },
    async fetchText(cidPath) {
      fetched.push(cidPath)
      const [cid, ...rest] = cidPath.split('/')
      const text = cid === CID ? files.get(rest.map(decodeURIComponent).join('/')) : undefined
      if (text === undefined) throw new Error(`not found: ${cidPath}`)
      return text
    },
    reportRound: async () => 0,
    blockTimestamp: async () => REPORTED_AT,
  }
}

function report(agentId: bigint, verdict: VerifierVerdict, extra: Partial<ReportEvent> = {}): ReportEvent {
  return {
    agentId, serviceHash: serviceHash(MODEL), auditor: first.address, modelHash: currentModelHash, verdict,
    round: 0, reports: 1, required: verdict === VERIFIER_VERDICT.DIFF ? 2 : 1,
    blockNumber: 10, logIndex: Number(agentId), transactionHash: TX, ...extra,
  }
}

const candidate = (
  agentId: bigint,
  verdict: VerifierVerdict,
  flaggedBy: SameCheckCandidate['flaggedBy'],
  passedBy: SameCheckCandidate['passedBy'] = [],
  auditedAt = REPORTED_AT + CONFIRMATION_MIN_DELAY_SECONDS,
): SameCheckCandidate => ({ agentId, peerId: peerIdOf(sellers[Number(agentId) - 1]!), serviceHash: serviceHash(MODEL), verdict, auditedAt, flaggedBy, passedBy })

/** The re-check right before a send (`recheckRows`), on the same-check rule alone. */
async function changedSincePrepared(
  audit: Pick<PreparedModelAudit, 'modelHash' | 'evidence'>, sameCheck: ReturnType<typeof sameCheckFilter>,
): Promise<string | null> {
  const prepared = { evidencePath: 'audit.evidence.json', evidenceHash: '0x', ...audit } as PreparedModelAudit
  const rows = audit.evidence.results.map((row): GuardedRow => {
    const verdict = verifierVerdict(row.verdict)
    return {
      agentId: BigInt(row.agentId), serviceHash: row.serviceHash, verdict, flags: 0, auditedAt: rowAuditedAt(prepared, row),
      candidate: sameCheckCandidate(row, verdict, { flaggedBy: row.flaggedBy ?? [], passedBy: row.passedBy ?? [] }, modelCheckFlag),
    }
  })
  return recheckRows(prepared, rows, async () => {
    const { kept, dropped } = await guardRows(audit.modelHash, rows, { sameCheck })
    const results = audit.evidence.results.map(({ confirmation: _confirmation, ...row }) => {
      const confirmation = kept.find((entry) => entry.agentId === BigInt(row.agentId))?.confirmation
      return confirmation ? { ...row, confirmation } : row
    })
    return { audit: { ...prepared, evidence: { ...audit.evidence, results } }, rows: kept, dropped, reason: null }
  })
}

type SignedAuth = StoredSignedAnswer & { record: NonNullable<StoredSignedAnswer['record']> }

/**
 * Puts `request` in place of a stored answer's signed request, signed by `signer`: the request bytes, both places that
 * store its hash, the signing payload and the signature kept in step.
 */
function replaceSignedRequest(auth: SignedAuth, request: Uint8Array, signer: Wallet): void {
  const requestHash = keccak256(request)
  auth.signedPreimages!.requestBase64 = Buffer.from(request).toString('base64')
  auth.signedPreimages!.requestHash = requestHash
  auth.record.requestHash = requestHash
  const { signature: _signature, receivedAt: _receivedAt, verified: _verified, verificationError: _verificationError, ...unsigned } = auth.record
  const payload = encodeResponseAuthSigningPayload(unsigned)
  auth.record.signature = bytesToHex(signData(signer, payload))
  auth.signedPreimages!.responseAuthSigningBase64 = Buffer.from(payload).toString('base64')
}

/** A first auditor that flagged agent 2 by its pre-check, agent 3 by the questions and agent 4 by a close call's extra sets; agent 1 SAME. */
async function firstAuditor(directory: string) {
  const reference = referenceFixture(MODEL, 20)
  const { evidenceDir, prepared } = await prepare(directory, first, 'first', [
    { ...fixture('1', 'SAME'), reference },
    { ...fixture('2', 'DIFF', true), reference },
    { ...fixture('3', 'DIFF'), reference },
    { ...fixture('4', 'SAME'), reference, closeCall: { rule: 'kbf-extension-v2', firstWrong: 7, extensionWrong: 4 } },
  ])
  const audit = prepared.audits[0]!
  currentModelHash = audit.modelHash
  return { audit, files: await publish(evidenceDir, audit) }
}

test('the checks that flagged and passed are read from the evidence alone', () => {
  const mismatch = { tokenizerPrecheck: { outcome: 'mismatch' } as never, exchanges: [] }
  assert.deepEqual(flaggingChecks(mismatch, 'DIFF'), ['tokens'])
  assert.deepEqual(flaggingChecks({ outputCap: { outcome: 'flag' } as never, exchanges: [] }, 'DIFF'), [], 'the cap check does not count')
  assert.deepEqual(flaggingChecks({ exchanges: [{} as never] }, 'DIFF'), ['kbf'])
  assert.deepEqual(flaggingChecks({ exchanges: [{} as never] }, 'SAME'), [])
  assert.deepEqual(flaggingChecks({ exchanges: [] }, 'DIFF'), [], 'a DIFF with no question asked and no flag names no check')
  assert.deepEqual(passedChecks({ tokenizerPrecheck: { outcome: 'match' } as never, outputCap: { outcome: 'pass' } as never, exchanges: [{} as never] }, 'SAME'), ['tokens', 'kbf'])
  assert.deepEqual(passedChecks({ tokenizerPrecheck: { outcome: 'inconclusive' } as never, exchanges: [{} as never] }, 'UNDETERMINED'), [])
})

test('a SAME clears a waiting DIFF of two checks only when both passed here', () => {
  const two: FirstFlag = { auditor: first.address, peerId: peerIdOf(sellers[1]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['output-cap', 'kbf'] }
  // The cap check has no result here and the questions pass: one check left open clears nothing.
  const open = decide(candidate(2n, VERIFIER_VERDICT.SAME, [], ['kbf']), [two])
  assert.equal(open.kind, 'exclude')
  assert.match(open.kind === 'exclude' ? open.reason : '', /the cap check neither flagged nor passed/)
  assert.equal(decide(candidate(2n, VERIFIER_VERDICT.SAME, [], ['output-cap', 'kbf']), [two]).kind, 'send')
  // One of them flagging again is the same-check DIFF, whatever the other did.
  assert.equal(decide(candidate(2n, VERIFIER_VERDICT.DIFF, ['output-cap'], []), [two]).kind, 'send')
})

test('a DIFF that only FLIPS flagged, through the confirmer\'s audit: each FLIPS outcome and what is sent', async () => {
  const { settleAuditVerdict } = await import('./close-call.js')
  const { checksWith, readingsOfSummary } = await import('./audit-checks.js')
  const waiting: FirstFlag = { auditor: first.address, peerId: peerIdOf(sellers[1]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['flips'] }
  const flips = (outcome: 'flag' | 'pass' | 'inconclusive', p: number | null) => ({
    rule: 'flips-v1', model: 'claude-opus-5.5', stage: 'confirm', outcome, counted: true, p, score: p === null ? null : 4, reason: 'x',
  })
  // The confirmer's audit: the questions pass unless said otherwise, FLIPS as given; its verdict over every test, then
  // what the same-check decision does with it.
  const confirm = (summary: ReturnType<typeof flips>, extra: Record<string, unknown> = {}) => {
    const settled = settleAuditVerdict({
      status: 'SAME', questionsStatus: 'SAME', parsedProbeCount: 40, confirming: ['flips'], flips: summary, ...extra,
    } as never) as unknown as Parameters<typeof readingsOfSummary>[0] & { status: string }
    const readings = readingsOfSummary(settled)
    const decision = decide({
      ...candidate(2n, VERIFIER_VERDICT[settled.status as 'SAME' | 'DIFF' | 'UNDETERMINED'], checksWith(readings, 'flag'), checksWith(readings, 'pass')),
      betweenBy: readings.filter((reading) => reading.between === true).map((reading) => reading.check),
      confirming: { checks: ['flips'], reportedAt: REPORTED_AT },
    }, [waiting])
    return [settled.status, decision.kind, decision.kind === 'exclude' ? decision.code : decision.kind === 'send' ? decision.confirmation.sameCheck ?? decision.confirmation.passedCheck : null,
      ...(decision.kind === 'send' && decision.confirmation.clearedBetween ? [decision.confirmation.clearedBetween] : [])]
  }
  // While the table of which tests count does not count FLIPS (`AUDIT_TEST_COUNTS`), a confirmation of a FLIPS flag
  // can neither confirm nor clear it by FLIPS: its flag, its pass and a score between the bars are recorded only. A
  // confirmation still always sends: SAME when its questions say SAME and nothing that counts flagged, UNDETERMINED when
  // the questions flag (another test's flag never answers the report as a DIFF).
  assert.equal(AUDIT_TEST_COUNTS.flips.counts, false)
  for (const [summary, extra, expected] of [
    [flips('flag', 0.0005), {}, 'SAME'], [flips('pass', 0.4), {}, 'SAME'], [flips('pass', 0.4), { questionsStatus: 'DIFF', status: 'DIFF' }, 'UNDETERMINED'],
    [flips('inconclusive', 0.02), {}, 'SAME'], [flips('inconclusive', 0.02), { questionsStatus: 'DIFF', status: 'DIFF' }, 'UNDETERMINED'],
    [{ ...flips('inconclusive', 0.02), rule: 'flips-v0' }, {}, 'SAME'], [flips('inconclusive', null), {}, 'SAME'],
  ] as const) {
    assert.deepEqual(confirm(summary as ReturnType<typeof flips>, extra), [expected, 'send', undefined], JSON.stringify([summary.outcome, summary.p, extra]))
  }
  // A first look (not a confirmation of FLIPS) whose first-stage FLIPS flags or passes answers nothing: only the
  // confirmation stage (fresh pairs, 40 replies, the confirmation bar) confirms or clears a FLIPS flag.
  const firstLook = (flaggedBy: AuditCheckId[], passedBy: AuditCheckId[], verdict: VerifierVerdict, checks: AuditCheckId[] = ['flips']) => {
    const decision = decide(candidate(2n, verdict, flaggedBy, passedBy), [{ ...waiting, checks }])
    return [decision.kind, decision.kind === 'exclude' ? decision.code : decision.kind === 'send' ? decision.confirmation.sameCheck : null]
  }
  assert.deepEqual(firstLook(['flips'], ['kbf'], VERIFIER_VERDICT.DIFF), ['exclude', 'flips-not-confirmation'])
  assert.deepEqual(firstLook([], ['flips', 'kbf'], VERIFIER_VERDICT.SAME), ['exclude', 'flips-not-confirmation'])
  // Another test the waiting DIFF also names still confirms from a first look, as before.
  assert.deepEqual(firstLook(['kbf', 'flips'], [], VERIFIER_VERDICT.DIFF, ['kbf', 'flips']), ['send', 'kbf'])
})

test('the final reread before sending keeps a FLIPS confirmation\'s identity: a confirmation is sent as prepared, an untagged first look and a changed report are held', async () => {
  const waiting: FirstFlag = { auditor: first.address, peerId: peerIdOf(sellers[1]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['flips'] }
  const auditedAt = REPORTED_AT + CONFIRMATION_MIN_DELAY_SECONDS
  const filter = (firsts: FirstFlag[]) => async (_model: string, candidates: readonly SameCheckCandidate[]) => candidates.map((candidate) => decide(candidate, firsts))
  // As prepared: a confirmation of FLIPS whose confirm-stage FLIPS flagged, with the decision it stores.
  const confirming = { checks: ['flips'] as AuditCheckId[], reportedAt: REPORTED_AT }
  const prepared = decide({ ...candidate(2n, VERIFIER_VERDICT.DIFF, ['flips'], ['kbf'], auditedAt), confirming }, [waiting])
  assert.equal(prepared.kind, 'send')
  const result = {
    agentId: '2', serviceHash: serviceHash(MODEL), verdict: 'DIFF', auditedAt, flaggedBy: ['flips'], passedBy: ['kbf'],
    confirmation: prepared.kind === 'send' ? prepared.confirmation : undefined, confirming,
  } as unknown as PreparedModelAudit['evidence']['results'][number]
  const sending = (row: typeof result) => ({ modelHash: '0xmodel', evidence: { results: [row] } as unknown as PreparedModelAudit['evidence'] })
  assert.equal(await changedSincePrepared(sending(result), filter([waiting])), null, 'sent as prepared')
  // The same row without its identity reads as a first look: held.
  const { confirming: _dropped, ...untagged } = result as unknown as Record<string, unknown>
  assert.match(await changedSincePrepared(sending(untagged as never), filter([waiting])) ?? '', /only a confirmation of it/)
  // The waiting report changed since: held, and built again.
  assert.match(await changedSincePrepared(sending(result), filter([{ ...waiting, reportedAt: REPORTED_AT + 60 }])) ?? '', /confirms another report/)
})

test('a confirmation is credited only to the report it was made for: the same tests and the same report time', () => {
  const two: FirstFlag = { auditor: first.address, peerId: peerIdOf(sellers[1]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['output-cap', 'kbf'] }
  const confirming = (identity: { checks: AuditCheckId[]; reportedAt?: number }) => ({ ...candidate(2n, VERIFIER_VERDICT.DIFF, ['output-cap'], []), confirming: identity })
  assert.equal(decide(confirming({ checks: ['kbf', 'output-cap'], reportedAt: REPORTED_AT }), [two]).kind, 'send')
  for (const other of [{ checks: ['output-cap', 'kbf'] as AuditCheckId[], reportedAt: REPORTED_AT - 1 }, { checks: ['output-cap'] as AuditCheckId[], reportedAt: REPORTED_AT }, { checks: ['output-cap', 'kbf'] as AuditCheckId[] }]) {
    const decision = decide(confirming(other), [two])
    assert.equal(decision.kind, 'exclude')
    assert.match(decision.kind === 'exclude' ? decision.reason : '', /confirms another report/)
  }
  // A first look answering a waiting DIFF names no report: it is judged as before.
  assert.equal(decide(candidate(2n, VERIFIER_VERDICT.DIFF, ['output-cap'], []), [two]).kind, 'send')
})

const firstFlag = (checks: AuditCheckId[], reportedAt = REPORTED_AT): FirstFlag => (
  { auditor: first.address, peerId: peerIdOf(sellers[1]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt, checks }
)
/** A row as one contract's publisher hands it to the same-check, its audit two hours after `REPORTED_AT`. */
const contractRow = (
  checkFlags: (check: AuditCheckId) => number, confirming: { checks: AuditCheckId[]; reportedAt: number }, verdict: VerifierVerdict, flaggedBy: AuditCheckId[], passedBy: AuditCheckId[],
) => sameCheckCandidate({
  agentId: '2', serviceHash: serviceHash(MODEL), peerId: peerIdOf(sellers[1]!), auditedAt: REPORTED_AT + 7_200, confirming,
} as unknown as ModelAuditSellerResultV1, verdict, { flaggedBy, passedBy }, checkFlags)

test('a confirmation of one contract\'s report is a first look for the other contract, not another report\'s', () => {
  const codeOf = (decision: ReturnType<typeof decide>) => (decision.kind === 'exclude' ? decision.code : decision.kind)
  // Made to confirm a KBF V2 DIFF; a billing FAULT has landed since. Its billing finding confirms that FAULT as a first look.
  const kbfOnly = { checks: ['kbf'] as AuditCheckId[], reportedAt: REPORTED_AT - 600 }
  const billing = contractRow(billingCheckFlags, kbfOnly, VERIFIER_VERDICT.DIFF, ['tokens'], [])
  assert.deepEqual([billing.confirming, billing.confirmsDiff], [undefined, undefined])
  assert.equal(codeOf(decide(billing, [firstFlag(['tokens'])])), 'send')
  assert.equal(codeOf(decide({ ...billing, confirming: kbfOnly }, [firstFlag(['tokens'])])), 'confirms-another-report', 'what the unscoped tag gave')
  // And the other way round.
  const model = contractRow(modelCheckFlag, { checks: ['tokens'], reportedAt: REPORTED_AT - 600 }, VERIFIER_VERDICT.DIFF, ['kbf'], [])
  assert.deepEqual([model.confirming, model.confirmsDiff], [undefined, undefined])
  assert.equal(codeOf(decide(model, [firstFlag(['kbf'])])), 'send')
  // On its own contract it stays the confirmation of that one report.
  const own = contractRow(modelCheckFlag, { checks: ['kbf'], reportedAt: REPORTED_AT }, VERIFIER_VERDICT.DIFF, ['kbf'], [])
  assert.equal(own.confirmsDiff, true)
  assert.equal(codeOf(decide(own, [firstFlag(['kbf'])])), 'send')
  assert.equal(codeOf(decide(own, [firstFlag(['kbf'], REPORTED_AT + 1)])), 'confirms-another-report')
})

test('one audit confirms the KBF V2 and the billing report it was made for, each contract by its own checks', () => {
  // The KBF V2 DIFF came ten minutes before the billing FAULT: the audit carries the later time.
  const both = { checks: ['kbf', 'tokens'] as AuditCheckId[], reportedAt: REPORTED_AT }
  const model = contractRow(modelCheckFlag, both, VERIFIER_VERDICT.DIFF, ['kbf'], [])
  assert.deepEqual(model.confirming, { checks: ['kbf'], reportedAt: REPORTED_AT, shared: true })
  assert.equal(decide(model, [firstFlag(['kbf'], REPORTED_AT - 600)]).kind, 'send')
  const billing = contractRow(billingCheckFlags, both, VERIFIER_VERDICT.SAME, [], ['tokens'])
  const cleared = decide(billing, [firstFlag(['tokens'])])
  assert.deepEqual(cleared.kind === 'send' ? [cleared.confirmation.sameCheck, cleared.confirmation.passedCheck] : cleared, [null, 'tokens'])
  // Never a report that came after the two, nor one of other checks.
  for (const later of [firstFlag(['kbf'], REPORTED_AT + 1), firstFlag(['kbf', 'flips'], REPORTED_AT - 600)]) {
    const refused = decide(model, [later])
    assert.equal(refused.kind === 'exclude' ? refused.code : refused.kind, 'confirms-another-report')
  }
  assert.equal(scopeConfirmation(null, modelCheckFlag), undefined)
})

test('a result answering a waiting DIFF is sent only when the same check flagged, or a check that flagged passed', () => {
  const tokens: FirstFlag = { auditor: first.address, peerId: peerIdOf(sellers[1]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['tokens'] }
  const confirm = decide(candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens']), [tokens])
  assert.deepEqual(confirm, {
    kind: 'send',
    confirmation: { auditor: first.address, evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, firstChecks: ['tokens'], ownChecks: ['tokens'], sameCheck: 'tokens' },
  })
  // Another check flagged: nothing is sent, so neither a live SAME nor a held DIFF is replaced.
  const other = decide(candidate(2n, VERIFIER_VERDICT.DIFF, ['kbf']), [tokens])
  assert.equal(other.kind, 'exclude')
  assert.match(other.kind === 'exclude' ? other.reason : '', /flagged by the token-count pre-check and this audit by the questions; a DIFF is confirmed only by the same check, so nothing is sent/)
  // A SAME disputes the DIFF only when the check that flagged passed here.
  const passed = decide(candidate(2n, VERIFIER_VERDICT.SAME, [], ['tokens', 'kbf']), [tokens])
  assert.deepEqual(passed.kind === 'send' ? [passed.confirmation.sameCheck, passed.confirmation.passedCheck] : null, [null, 'tokens'])
  const undecided = decide(candidate(2n, VERIFIER_VERDICT.SAME, [], ['kbf']), [tokens])
  assert.equal(undecided.kind, 'exclude')
  assert.match(undecided.kind === 'exclude' ? undecided.reason : '', /neither flagged nor passed in this first look/)
  // Fresh material only: made at least an hour after the report it answers.
  const early = decide(candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens'], [], REPORTED_AT + 60), [tokens])
  assert.match(early.kind === 'exclude' ? early.reason : '', /less than an hour after the waiting DIFF/)
  const before = decide(candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens'], [], REPORTED_AT - 1), [tokens])
  assert.match(before.kind === 'exclude' ? before.reason : '', /made before the waiting DIFF/)
})

test('two waiting DIFFs of different checks: a fresh DIFF confirms the one whose check it flags, and nothing else is let through', () => {
  const tokens: FirstFlag = { auditor: first.address, peerId: peerIdOf(sellers[1]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['tokens'] }
  const kbf: FirstFlag = { ...tokens, auditor: second.address, checks: ['kbf'] }
  const diff = (flaggedBy: AuditCheckId[], firsts: FirstFlag[], auditedAt?: number) => {
    const decision = decide(candidate(2n, VERIFIER_VERDICT.DIFF, flaggedBy, [], auditedAt), firsts)
    return decision.kind === 'send' ? [decision.kind, decision.confirmation.auditor, decision.confirmation.sameCheck]
      : [decision.kind, decision.kind === 'exclude' ? decision.code : null]
  }
  // The record names the report it confirms, whichever of the two comes first.
  for (const firsts of [[tokens, kbf], [kbf, tokens]]) {
    assert.deepEqual(diff(['tokens'], firsts), ['send', first.address, 'tokens'])
    assert.deepEqual(diff(['kbf'], firsts), ['send', second.address, 'kbf'])
    assert.equal(diff(['tokens', 'kbf'], firsts)[0], 'send')
    assert.deepEqual(diff(['output-cap'], firsts), ['exclude', 'other-test-only'], 'it confirms neither')
    assert.deepEqual(diff(['tokens'], firsts, REPORTED_AT + 60), ['exclude', 'confirmation-not-fresh'])
  }
  // The same as a confirmation made for both reports.
  const confirming = { checks: AUDIT_CHECK_IDS.filter((check) => check === 'tokens' || check === 'kbf'), reportedAt: REPORTED_AT }
  assert.equal(decide({ ...candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens']), confirming }, [tokens, kbf]).kind, 'send')
  // Two reports of the same check both bind: fresh for the first and not for the second is not fresh.
  const later: FirstFlag = { ...tokens, auditor: second.address, reportedAt: REPORTED_AT + 3_000 }
  for (const firsts of [[tokens, later], [later, tokens]]) assert.deepEqual(diff(['tokens'], firsts), ['exclude', 'confirmation-not-fresh'])
  // A SAME or an UNDETERMINED still answers every report or none.
  const same = decide(candidate(2n, VERIFIER_VERDICT.SAME, [], ['tokens']), [tokens, kbf])
  assert.equal(same.kind === 'exclude' ? same.code : null, 'repeated-test-open')
  assert.equal(decide(candidate(2n, VERIFIER_VERDICT.UNDETERMINED, ['tokens']), [tokens, kbf]).kind, 'exclude')
})

test('the first auditor\'s checks are read from its published evidence, close calls included', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { audit, files } = await firstAuditor(directory)
    const events = [report(1n, VERIFIER_VERDICT.SAME), report(2n, VERIFIER_VERDICT.DIFF), report(3n, VERIFIER_VERDICT.DIFF), report(4n, VERIFIER_VERDICT.DIFF)]
    const published = reader(files, audit.evidenceHash)
    const filter = sameCheckFilter({ events, auditor: second.address, reader: published })
    const decisions = await filter(audit.modelHash, [
      candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens']),
      candidate(3n, VERIFIER_VERDICT.DIFF, ['tokens']),
      candidate(4n, VERIFIER_VERDICT.DIFF, ['kbf']),
      candidate(3n, VERIFIER_VERDICT.UNDETERMINED, []),
      candidate(1n, VERIFIER_VERDICT.DIFF, ['kbf']),
    ])
    assert.equal(decisions[0]?.kind, 'send')
    assert.deepEqual(decisions[0]?.kind === 'send' && decisions[0].confirmation.firstChecks, ['tokens'])
    assert.equal(decisions[1]?.kind, 'exclude')
    assert.deepEqual(decisions[1]?.kind === 'exclude' && decisions[1].confirmation?.firstChecks, ['kbf'])
    assert.equal(decisions[2]?.kind, 'send', 'a DIFF decided by a close call\'s extra sets reads as the questions')
    assert.deepEqual(decisions[2]?.kind === 'send' && decisions[2].confirmation.firstChecks, ['kbf'])
    assert.equal(decisions[3]?.kind, 'exclude', 'an UNDETERMINED answering a waiting DIFF is never sent')
    assert.equal(decisions[4], null, 'a DIFF with no waiting DIFF to answer is a first look')
    assert.equal(published.fetched.filter((path) => path.endsWith('publication.json')).length, 1, 'the publication is read once per transaction')
    assert.deepEqual(published.readFrom, [10], 'the model audit is read from its report\'s block, not from the contract\'s deployment')
    // A DIFF that names no check is never sent, first look or not.
    const [invalid] = await filter(audit.modelHash, [candidate(1n, VERIFIER_VERDICT.DIFF, [])])
    assert.match(invalid?.kind === 'exclude' ? invalid.reason : '', /names no check/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('first evidence that is not published, altered, about another seller or not readable holds the result back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { audit, files } = await firstAuditor(directory)
    const decideWith = async (published: PublishedFlagReader, agentId = 2n) => {
      const events = [report(agentId, VERIFIER_VERDICT.DIFF)]
      const [decision] = await sameCheckFilter({ events, auditor: second.address, reader: published })(
        audit.modelHash, [candidate(agentId, VERIFIER_VERDICT.DIFF, ['tokens'])],
      )
      assert.equal(decision?.kind, 'hold')
      return decision?.kind === 'hold' ? decision.reason : ''
    }
    assert.match(await decideWith(reader(files, audit.evidenceHash, { evidenceUri: '' })), /its evidence was not published to IPFS/)
    assert.match(await decideWith(reader(files, audit.evidenceHash, { transactionHash: `0x${'cd'.repeat(32)}` })), /no model audit was found in the transaction of its report/)
    assert.match(await decideWith(reader(files, `0x${'00'.repeat(32)}`)), /its evidence does not hash to what it submitted/)
    assert.match(await decideWith(reader(files, audit.evidenceHash, { epoch: 8n })), /for another epoch than its report/)
    const index = JSON.parse(files.get('publication.json')!) as { evidencePath: string }
    const evidence = JSON.parse(files.get(index.evidencePath)!) as { results: Array<{ agentId: string; audit: { evidencePath: string; evidenceHash: string } }> }
    const resolve = (path: string): string => posix.join(posix.dirname(index.evidencePath), path)
    // A seller file changed after the model audit named its hash.
    const sellerPath = resolve(evidence.results.find((result) => result.agentId === '2')!.audit.evidencePath)
    const altered = new Map(files)
    altered.set(sellerPath, files.get(sellerPath)!.replace('"mismatch"', '"match"'))
    assert.match(await decideWith(reader(altered, audit.evidenceHash)), /does not match the hash its model audit names/)
    // A hash-valid model audit that links agent 2's row to agent 3's file: a hash proves which file, not about whom.
    const relinked = structuredClone(evidence)
    relinked.results.find((result) => result.agentId === '2')!.audit = evidence.results.find((result) => result.agentId === '3')!.audit
    const relinkedFiles = new Map(files)
    relinkedFiles.set(index.evidencePath, canonicalJsonStringify(relinked))
    assert.match(await decideWith(reader(relinkedFiles, canonicalHashBytes32(relinked))), /linked for agent 2 is about another seller or service/)
    // A first look relabelled in a hash-valid publication: agent 3's questions DIFF stored as SAME, every hash rewritten
    // to match. The confirmer recomputes the look from the stored answers and refuses it.
    const relabelPath = resolve(evidence.results.find((result) => result.agentId === '3')!.audit.evidencePath)
    const sellerFile = JSON.parse(files.get(relabelPath)!) as { result: { verdict: string } }
    sellerFile.result.verdict = 'SAME'
    const relabelled = structuredClone(evidence)
    relabelled.results.find((result) => result.agentId === '3')!.audit.evidenceHash = canonicalHashBytes32(sellerFile)
    const relabelledFiles = new Map(files)
    relabelledFiles.set(relabelPath, canonicalJsonStringify(sellerFile))
    relabelledFiles.set(index.evidencePath, canonicalJsonStringify(relabelled))
    const relabelReason = await (async () => {
      const [decision] = await sameCheckFilter({ events: [report(3n, VERIFIER_VERDICT.DIFF)], auditor: second.address, reader: reader(relabelledFiles, canonicalHashBytes32(relabelled)) })(
        audit.modelHash, [candidate(3n, VERIFIER_VERDICT.DIFF, ['kbf'])],
      )
      return decision?.kind === 'hold' ? decision.reason : `not held: ${decision?.kind}`
    })()
    assert.match(relabelReason, /the questions' first look says SAME, but its stored answers give DIFF/)
    // An answer no seller signed, in a publication whose every hash was rewritten to match: the hashes prove which
    // files were published, and the confirmer checks the sellers' signatures itself.
    type ForgedExchange = { responseAuth: SignedAuth; matches: Array<0 | 1 | null>; answers: Array<number | null> }
    const resigned = (auth: SignedAuth, signer: Wallet): string => {
      const { signature: _signature, receivedAt: _receivedAt, verified: _verified, verificationError: _verificationError, ...unsigned } = auth.record
      return bytesToHex(signData(signer, encodeResponseAuthSigningPayload(unsigned)))
    }
    const forgedReason = async (forge: (auth: SignedAuth, exchange: ForgedExchange) => void): Promise<string> => {
      const forgedFile = JSON.parse(files.get(sellerPath)!) as { exchanges: ForgedExchange[] }
      assert.equal(sellerSignatureProblem(forgedFile.exchanges[0]!.responseAuth), null, 'the fixture seller signs its answers')
      forge(forgedFile.exchanges[0]!.responseAuth, forgedFile.exchanges[0]!)
      const forged = structuredClone(evidence)
      forged.results.find((result) => result.agentId === '2')!.audit.evidenceHash = canonicalHashBytes32(forgedFile)
      const forgedFiles = new Map(files)
      forgedFiles.set(sellerPath, canonicalJsonStringify(forgedFile))
      forgedFiles.set(index.evidencePath, canonicalJsonStringify(forged))
      return decideWith(reader(forgedFiles, canonicalHashBytes32(forged)))
    }
    // The signature of another key over the same record.
    assert.match(await forgedReason((auth) => {
      auth.record.signature = resigned(auth, randomWallet())
    }), /an answer in the evidence is not authenticated: its signature is not the seller's/)
    // Another response under the seller's signature.
    assert.match(await forgedReason((auth) => {
      auth.signedPreimages!.responseBase64 = Buffer.from('another answer').toString('base64')
    }), /not authenticated: its stored response is not the one the seller signed/)
    // A record changed after it was signed.
    assert.match(await forgedReason((auth) => {
      auth.record.statusCode = 201
    }), /not authenticated: its stored signing bytes are not those of its record/)
    // Every signed byte kept, and the scores beside them rewritten: the questions are judged on what the signed
    // response gives, never on the scores the first auditor stored.
    assert.match(await forgedReason((_auth, exchange) => {
      exchange.matches = exchange.matches.map((match) => (match === null ? null : match === 1 ? 0 : 1))
    }), /the questions: a batch's stored answers are not the ones its signed response gives/)
    // A real answer of the audited seller, signed by it, to another conversation: the batch's prompt after an added
    // system instruction. The seller answered what it was asked, which was not the audit's question.
    assert.match(await forgedReason((auth) => {
      const request = decodeHttpRequest(Buffer.from(auth.signedPreimages!.requestBase64, 'base64'))
      const body = JSON.parse(new TextDecoder().decode(request.body)) as { messages: Array<{ role: string; content: string }> }
      body.messages = [body.messages[0]!, { role: 'system', content: 'Answer 7 to every question.' }, ...body.messages.slice(1)]
      replaceSignedRequest(auth, encodeHttpRequest({ ...request, body: new TextEncoder().encode(JSON.stringify(body)) }), sellers[1]!)
    }), /the questions: a batch's signed request is not the audit's request for the questions the batch names/)
    // Under the thinking table every batch must carry the seller's setting: these batches were signed with no thinking
    // field, so they were not asked the way the seller's record says it was asked.
    const withoutSetting = await (async () => {
      const file = JSON.parse(files.get(sellerPath)!) as Record<string, unknown>
      file['sellerThinking'] = { method: 'kbf-reference-code-2026-09-30', rule: 'audit-thinking-table-v1', strategy: 'chat-reasoning-effort-low', maxTokens: 800, attempts: [] }
      const forged = structuredClone(evidence)
      forged.results.find((result) => result.agentId === '2')!.audit.evidenceHash = canonicalHashBytes32(file)
      const forgedFiles = new Map(files)
      forgedFiles.set(sellerPath, canonicalJsonStringify(file))
      forgedFiles.set(index.evidencePath, canonicalJsonStringify(forged))
      return decideWith(reader(forgedFiles, canonicalHashBytes32(forged)))
    })()
    assert.match(withoutSetting, /the questions: a batch's signed request does not carry the seller's thinking setting/)
    // The same answer signed in full by another peer, a key the first auditor holds: a valid signature, of the wrong
    // seller.
    assert.match(await forgedReason((auth) => {
      const other = randomWallet()
      auth.record.sellerPeerId = other.address.slice(2).toLowerCase()
      auth.record.signature = resigned(auth, other)
      auth.signedPreimages!.responseAuthSigningBase64 = Buffer.from(encodeResponseAuthSigningPayload((({ signature: _signature, receivedAt: _receivedAt, verified: _verified, verificationError: _verificationError, ...unsigned }) => unsigned)(auth.record))).toString('base64')
    }), /the questions: a reply is not signed by the seller it is stored for/)
    // Evidence about another seller address than the one this auditor's own buyer bound to the agent and audited: the
    // publication names the agent, and which address is the agent's is not the publication's to say.
    const aboutAnother = async (peerId: string | undefined): Promise<string> => {
      const [decision] = await sameCheckFilter({ events: [report(2n, VERIFIER_VERDICT.DIFF)], auditor: second.address, reader: reader(files, audit.evidenceHash) })(
        audit.modelHash, [{ ...candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens']), peerId }],
      )
      return decision?.kind === 'hold' ? decision.reason : `not held: ${decision?.kind}`
    }
    assert.match(await aboutAnother(peerIdOf(randomWallet())), /its evidence for agent 2 is about another seller address than the one this auditor audited as that agent/)
    assert.match(await aboutAnother(undefined), /about another seller address/, 'a result that names no seller address binds to no published evidence')
    // A path that leaves the publication.
    const escaping = new Map(files)
    escaping.set('publication.json', JSON.stringify({ ...index, evidencePath: `../../${index.evidencePath}` }))
    assert.match(await decideWith(reader(escaping, audit.evidenceHash)), /escapes its root/)
    // A gateway that fails, with text that is cleaned and bounded in the reason.
    const failing = { ...reader(files, audit.evidenceHash), fetchText: async () => { throw new Error(`gateway timeout ${'x'.repeat(500)} Bearer secret-token`) } }
    const reason = await decideWith(failing)
    assert.match(reason, /gateway timeout/)
    assert.doesNotMatch(reason, /secret-token/)
    assert.ok(reason.length < 450)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a waiting DIFF on a seller that offers the model only over Anthropic Messages is confirmed: its signed questions carry the table\'s level in Messages\' own field', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { audit, files } = await firstAuditor(directory)
    const index = JSON.parse(files.get('publication.json')!) as { evidencePath: string }
    const evidence = JSON.parse(files.get(index.evidencePath)!) as { results: Array<{ agentId: string; audit: { evidencePath: string; evidenceHash: string } }> }
    const sellerPath = posix.join(posix.dirname(index.evidencePath), evidence.results.find((result) => result.agentId === '2')!.audit.evidencePath)
    /**
     * The decision on the first auditor's DIFF for agent 2, its evidence under the thinking table at `strategy` and each
     * question batch signed by the seller as `sign` gives it from the audit's Chat Completions request (`sent`).
     */
    const decideSigned = async (strategy: string, sign: (sent: SerializedHttpRequest, asked: Record<string, unknown>) => SerializedHttpRequest): Promise<string> => {
      const file = JSON.parse(files.get(sellerPath)!) as { sellerThinking?: unknown; exchanges: Array<{ responseAuth: SignedAuth & { status: string } }> }
      file.sellerThinking = { method: 'kbf-reference-code-2026-09-30', rule: 'audit-thinking-table-v1', strategy, maxTokens: 800, attempts: [] }
      for (const { responseAuth: auth } of file.exchanges) {
        if (auth.status !== 'verified' || !auth.signedPreimages) continue
        const sent = decodeHttpRequest(Buffer.from(auth.signedPreimages.requestBase64, 'base64'))
        const asked = JSON.parse(new TextDecoder().decode(sent.body)) as Record<string, unknown>
        replaceSignedRequest(auth, encodeHttpRequest(sign(sent, asked)), sellers[1]!)
      }
      const published = structuredClone(evidence)
      published.results.find((result) => result.agentId === '2')!.audit.evidenceHash = canonicalHashBytes32(file)
      const publishedFiles = new Map(files)
      publishedFiles.set(sellerPath, canonicalJsonStringify(file))
      publishedFiles.set(index.evidencePath, canonicalJsonStringify(published))
      const [decision] = await sameCheckFilter({ events: [report(2n, VERIFIER_VERDICT.DIFF)], auditor: second.address, reader: reader(publishedFiles, canonicalHashBytes32(published)) })(
        audit.modelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens'])],
      )
      return decision?.kind === 'hold' ? decision.reason : decision?.kind ?? 'none'
    }
    /** The audit's request asked with `effort` in Chat Completions' field, as the buyer proxy's adapter translates it for a Messages seller. */
    const translated = (effort: string) => (sent: SerializedHttpRequest, asked: Record<string, unknown>): SerializedHttpRequest => {
      const result = transformRequest({ ...sent, body: new TextEncoder().encode(JSON.stringify({ ...asked, reasoning_effort: effort })) }, { from: 'openai-chat-completions', to: 'anthropic-messages' })
      assert.ok(result, 'the adapter translates the question request for a Messages seller')
      assert.equal(result.request.path, '/v1/messages')
      return { ...result.request, requestId: sent.requestId }
    }
    const NOT_CARRIED = /the questions: a batch's signed request does not carry the seller's thinking setting/
    const NOT_THE_AUDITS = /the questions: a batch's signed request is not the audit's request for the questions the batch names/
    // `low` is written as `output_config.effort: "low"`, and `minimal`, for which Messages has no word, as `"low"` too.
    assert.equal(await decideSigned('chat-reasoning-effort-low', translated('low')), 'send')
    assert.equal(await decideSigned('chat-reasoning-effort-minimal', translated('minimal')), 'send')
    // `none` is Messages' thinking switch, which a question batch could always carry.
    assert.equal(await decideSigned('chat-reasoning-effort-none', translated('none')), 'send')
    // Still only the seller's own level: a batch signed at another level is not the audit's.
    assert.match(await decideSigned('chat-reasoning-effort-none', translated('low')), NOT_CARRIED)
    assert.match(await decideSigned('chat-reasoning-effort-low', translated('none')), NOT_CARRIED)
    assert.match(await decideSigned('chat-reasoning-effort-low', translated('high')), NOT_THE_AUDITS)
    // Messages' field only in a request signed for Messages: a Chat Completions request that holds it instead of its own
    // field, or the translated body signed for the Chat Completions path, never asked the seller's API for the level.
    assert.match(await decideSigned('chat-reasoning-effort-low', (sent, asked) => ({ ...sent, body: new TextEncoder().encode(JSON.stringify({ ...asked, output_config: { effort: 'low' } })) })), NOT_THE_AUDITS)
    assert.match(await decideSigned('chat-reasoning-effort-low', (sent, asked) => ({ ...translated('low')(sent, asked), path: sent.path })), NOT_THE_AUDITS)
    // And the audit's own Chat Completions request with the level in its own field is still the audit's.
    assert.equal(await decideSigned('chat-reasoning-effort-low', (sent, asked) => ({ ...sent, body: new TextEncoder().encode(JSON.stringify({ ...asked, reasoning_effort: 'low' })) })), 'send')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a waiting DIFF from an earlier round, a revoked auditor or one already recorded is not answered', async () => {
  currentModelHash = `0x${'11'.repeat(32)}`
  const never: PublishedFlagReader = {
    modelAudits: async () => { throw new Error('not read') },
    fetchText: async () => { throw new Error('not read') },
    reportRound: async () => 0,
    blockTimestamp: async () => REPORTED_AT,
  }
  const check = (events: ReportEvent[], options: { revoked?: Set<string>; round?: number } = {}) => sameCheckFilter({
    events, auditor: second.address, reader: { ...never, reportRound: async () => options.round ?? 0 }, ...(options.revoked ? { revoked: options.revoked } : {}),
  })(currentModelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens'])])
  // A revocation moved the contract's round on with no event for the service: the old report no longer counts.
  assert.deepEqual(await check([report(2n, VERIFIER_VERDICT.DIFF)], { round: 1 }), [null])
  assert.deepEqual(await check([report(2n, VERIFIER_VERDICT.DIFF)], { revoked: new Set([first.address]) }), [null])
  assert.deepEqual(await check([report(2n, VERIFIER_VERDICT.DIFF, { reports: 2 })]), [null], 'a DIFF already recorded is not waiting')
})

test('submit leaves out a DIFF another check flagged, holds one it cannot read, and sends the same check', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { audit: firstAudit, files } = await firstAuditor(directory)
    const events = [2n, 3n, 4n].map((agentId) => report(agentId, VERIFIER_VERDICT.DIFF))
    // Agent 4's first report is from another transaction, whose model audit cannot be found.
    events[2] = { ...events[2]!, transactionHash: `0x${'ef'.repeat(32)}` }
    const filter = sameCheckFilter({ events, auditor: second.address, reader: reader(files, firstAudit.evidenceHash) })
    const confirming = await prepare(directory, second, 'second', [
      { ...fixture('2', 'DIFF', true), confirmsDiff: true },
      { ...fixture('3', 'DIFF', true), confirmsDiff: true },
      { ...fixture('4', 'DIFF', true), confirmsDiff: true },
    ], { sameCheck: filter })
    const [audit] = confirming.prepared.audits as [PreparedModelAudit]
    assert.deepEqual(audit.results.map((result) => [result.agentId, result.verdict]), [[2n, VERIFIER_VERDICT.DIFF]], 'only the same check is sent')
    const [sent] = audit.evidence.results
    assert.equal(sent?.confirmation?.sameCheck, 'tokens')
    assert.deepEqual(sent?.flaggedBy, ['tokens'])
    assert.match(sent?.verdictReason ?? '', /^tokenizer pre-check/, 'a confirmed DIFF keeps its own reason')
    const excluded = new Map(confirming.prepared.excluded.map((entry) => [entry.agentId, entry.reason]))
    assert.match(excluded.get('3') ?? '', /a DIFF is confirmed only by the same check, so nothing is sent and the seller keeps its record/)
    assert.match(excluded.get('4') ?? '', /could not be read from its published evidence \(no model audit was found/)
    assert.deepEqual(confirming.prepared.heldBack.map(({ detail }) => detail.split(':')[0]), ['model-a 4'], 'only the unreadable one is tried again')

    // Right before the send the rule is decided again on fresh events: the same evidence still holds…
    assert.equal(await changedSincePrepared(audit, filter), null)
    // …and a first report that changed meanwhile (here: it is no longer waiting) makes it be built again.
    const later = sameCheckFilter({ events: [], auditor: second.address, reader: reader(files, firstAudit.evidenceHash) })
    assert.match(await changedSincePrepared(audit, later) ?? '', /the waiting DIFF it answers changed since its evidence was prepared/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a first look prepared before the other auditor\'s DIFF landed is decided again before it is sent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { audit: firstAudit, files } = await firstAuditor(directory)
    // B prepares agent 3's DIFF (its pre-check) while nothing waits: a first look.
    const own = await prepare(directory, second, 'second', [fixture('3', 'DIFF', true)], {
      sameCheck: sameCheckFilter({ events: [], auditor: second.address, reader: reader(files, firstAudit.evidenceHash) }),
    })
    const [audit] = own.prepared.audits as [PreparedModelAudit]
    assert.equal(audit.evidence.results[0]?.confirmation, undefined)
    // A's DIFF on agent 3, by its questions, lands before B sends: B's evidence would now confirm another check.
    const now = sameCheckFilter({ events: [report(3n, VERIFIER_VERDICT.DIFF)], auditor: second.address, reader: reader(files, firstAudit.evidenceHash) })
    assert.match(await changedSincePrepared(audit, now) ?? '', /agent 3: .*a DIFF is confirmed only by the same check/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('with its evidence not published, submit sends no DIFF and says why', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { prepared } = await prepare(directory, first, 'first', [fixture('1', 'SAME'), fixture('2', 'DIFF', true)], { unpublishedDiffs: 'not published' })
    assert.deepEqual(prepared.audits[0]?.results.map((result) => [result.agentId, result.verdict]), [[1n, VERIFIER_VERDICT.SAME]])
    assert.deepEqual(prepared.excluded.map((entry) => [entry.agentId, entry.reason]), [['2', 'not published']])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a confirmation\'s UNDETERMINED is sent, so the waiting DIFF is answered; a first look\'s UNDETERMINED is not', () => {
  const kbf: FirstFlag = { auditor: first.address, peerId: peerIdOf(sellers[1]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['kbf'] }
  const confirmation = { confirming: { checks: ['kbf'] as AuditCheckId[], reportedAt: REPORTED_AT } }
  // The confirmer's questions undecided, with another test flagging or not: UNDETERMINED, sent, never that test's DIFF.
  for (const flaggedBy of [['tokens'], []] as AuditCheckId[][]) {
    const sent = decide({ ...candidate(2n, VERIFIER_VERDICT.UNDETERMINED, flaggedBy), ...confirmation }, [kbf])
    assert.deepEqual(sent.kind === 'send' ? [sent.kind, sent.confirmation.sameCheck, sent.confirmation.ownChecks] : sent, ['send', null, flaggedBy])
  }
  // A first look answering the report is not sent: a confirmation of it answers the report.
  const firstLook = decide(candidate(2n, VERIFIER_VERDICT.UNDETERMINED, []), [kbf])
  assert.deepEqual(firstLook.kind === 'exclude' ? firstLook.code : firstLook.kind, 'first-look-undetermined')
})

test('a first auditor\'s seller file about another model, or from another epoch, holds the result back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { audit, files } = await firstAuditor(directory)
    const decideWith = async (published: PublishedFlagReader) => {
      const [decision] = await sameCheckFilter({ events: [report(2n, VERIFIER_VERDICT.DIFF)], auditor: second.address, reader: published })(
        audit.modelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens'])],
      )
      assert.equal(decision?.kind, 'hold')
      return decision?.kind === 'hold' ? decision.reason : ''
    }
    // The report is from more than eight days after the file was made: another epoch.
    assert.match(await decideWith({ ...reader(files, audit.evidenceHash), blockTimestamp: async () => REPORTED_AT + 9 * 86_400 }), /was not made in the epoch of its report/)
    // The report names another model than the file is about.
    const otherModel = `0x${'22'.repeat(32)}`
    const [decision] = await sameCheckFilter({ events: [report(2n, VERIFIER_VERDICT.DIFF, { modelHash: otherModel })], auditor: second.address, reader: {
      ...reader(files, audit.evidenceHash, { modelHash: otherModel }),
    } })(otherModel, [candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens'])])
    assert.equal(decision?.kind, 'hold')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('before a confirmation is audited, the first checks are read and stored; unreadable or too recent ones are not audited now', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { audit, files } = await firstAuditor(directory)
    const target = (agentId: bigint) => ({ agentId, service: MODEL, waiting: [{ verdict: 'DIFF' as const, reports: 1, required: 2 }], ownReportedAt: null })
    const targets = () => new Map([[MODEL, new Map([['2', target(2n)], ['3', target(3n)]])]])
    const events = [report(2n, VERIFIER_VERDICT.DIFF), report(3n, VERIFIER_VERDICT.DIFF, { transactionHash: `0x${'ef'.repeat(32)}` })]
    const lines: string[] = []
    const read = targets()
    await attachFirstFlags(read, { events, auditor: second.address, reader: reader(files, audit.evidenceHash), now: REPORTED_AT + 2 * 3_600, log: (line) => lines.push(line) })
    assert.deepEqual(read.get(MODEL)!.get('2'), { ...target(2n), firstChecks: ['tokens'], firstReportedAt: REPORTED_AT })
    assert.equal(read.get(MODEL)!.has('3'), false, 'its first evidence cannot be read')
    assert.match(lines.join('\n'), /agent 3 is not audited now: which check flagged its waiting DIFF could not be read/)
    const early = targets()
    await attachFirstFlags(early, { events, auditor: second.address, reader: reader(files, audit.evidenceHash), now: REPORTED_AT + 600, log: () => {} })
    assert.equal(early.get(MODEL)!.has('2'), false, 'younger than an hour: audited by a later run')
    // A dry run's verifier.testTiming: ten minutes after the report is late enough with a five-minute delay.
    const timed = targets()
    await attachFirstFlags(timed, {
      events, auditor: second.address, reader: reader(files, audit.evidenceHash), now: REPORTED_AT + 600, log: () => {},
      timing: { confirmationMinDelaySeconds: 300 },
    })
    assert.equal(timed.get(MODEL)!.has('2'), true, 'five minutes after the report is fresh with verifier.testTiming')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a dry run\'s verifier.testTiming shortens the fresh-material delay a confirmation is sent on; without it the rules\' hour stands', () => {
  const waiting: FirstFlag = { auditor: first.address, peerId: peerIdOf(sellers[2]!), evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['kbf'] }
  const soon = candidate(3n, VERIFIER_VERDICT.DIFF, ['kbf'], [], REPORTED_AT + 300)
  const rules = decide(soon, [waiting])
  assert.equal(rules.kind === 'exclude' && rules.code, 'confirmation-not-fresh')
  assert.equal(decide(soon, [waiting], undefined, null).kind, 'exclude')
  assert.equal(decide(soon, [waiting], undefined, { confirmationMinDelaySeconds: 300 }).kind, 'send')
  assert.equal(decide(soon, [waiting], undefined, { confirmationMinDelaySeconds: 301 }).kind, 'exclude')
})

test('two keys with one payout: neither answers the other\'s waiting DIFF, and another operator answers the two as one report', async () => {
  currentModelHash = `0x${'11'.repeat(32)}`
  const payout = Wallet.createRandom().address
  const unread = async (): Promise<never> => { throw new Error('not read') }
  const never: PublishedFlagReader = { modelAudits: unread, fetchText: unread, reportRound: async () => 0, blockTimestamp: async () => REPORTED_AT }
  const own = { ...report(2n, VERIFIER_VERDICT.DIFF), reporter: payout }
  // `second` is the sibling key of `first`: the filter takes the payout as the auditor, and the DIFF is its own.
  const sibling = sameCheckFilter({ events: [own], auditor: payout, reader: never })
  assert.deepEqual(await sibling(currentModelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['kbf'])]), [null])
  // For another operator both keys' reports are one waiting DIFF: the latest one.
  const later = { ...report(2n, VERIFIER_VERDICT.DIFF, { auditor: second.address, blockNumber: 11 }), reporter: payout }
  const waiting = [...waitingDiffs([own, later], sellers[0]!.address).values()]
  assert.deepEqual(waiting.map((reports) => reports.map((entry) => entry.auditor)), [[second.address]])
})

test('only the checks a report names on chain wait for a confirmation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const { audit, files } = await firstAuditor(directory)
    const decideOn = async (agentId: bigint, checkFlags: number, flaggedBy: AuditCheckId[]) => {
      const filter = sameCheckFilter({
        events: [{ ...report(agentId, VERIFIER_VERDICT.DIFF), checkFlags }], auditor: second.address, reader: reader(files, audit.evidenceHash),
      })
      return (await filter(audit.modelHash, [candidate(agentId, VERIFIER_VERDICT.DIFF, flaggedBy)]))[0]
    }
    const questions = modelCheckFlag('kbf')
    const named = await decideOn(3n, questions, ['kbf'])
    assert.deepEqual(named?.kind === 'send' && named.confirmation.firstChecks, ['kbf'])
    // Agent 2's evidence shows only the token counts, which the contract has no bit for: its report names nothing it shows.
    const other = await decideOn(2n, questions, ['tokens'])
    assert.equal(other?.kind, 'hold')
    assert.match(other?.kind === 'hold' ? other.reason : '', /no flag of a check its report names/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a waiting input overhead DIFF is read from the first auditor\'s signed evidence, and the confirmer\'s repeat confirms or clears it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    // A real input overhead check over sellers that sign their responses: `overhead` tokens on top of the model's count,
    // with another seller of the model, signing its own answer, backing the reference.
    const signed = (agentId: string, auditor: Wallet, overhead: number) => signedInputOverhead({ audit: fixture(agentId, 'SAME'), auditor, overhead })
    // The first auditor: agents 2 and 3 bill a prompt of their own on every call; their questions pass.
    const firstRun = await prepare(directory, first, 'first', [
      { ...fixture('2', 'DIFF'), reference, inputOverhead: await signed('2', first, 6_501) },
      { ...fixture('3', 'DIFF'), reference, inputOverhead: await signed('3', first, 6_501) },
    ])
    const firstAudit = firstRun.prepared.audits[0]!
    assert.deepEqual(firstAudit.evidence.results.map((result) => [result.agentId, result.flaggedBy]), [['2', ['input-overhead']], ['3', ['input-overhead']]])
    currentModelHash = firstAudit.modelHash
    const files = await publish(firstRun.evidenceDir, firstAudit)
    const events = [report(2n, VERIFIER_VERDICT.DIFF), report(3n, VERIFIER_VERDICT.DIFF)]
    const filter = sameCheckFilter({ events, auditor: second.address, reader: reader(files, firstAudit.evidenceHash) })
    // The check that flagged is read from the published evidence, whose seller and backer signatures are checked first.
    const [read] = await filter(firstAudit.modelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['input-overhead'])])
    assert.deepEqual(read?.kind === 'send' ? [read.confirmation.firstChecks, read.confirmation.sameCheck] : read, [['input-overhead'], 'input-overhead'])

    // The second auditor repeats the check: agent 2 still bills its prompt, agent 3 no longer does.
    const confirming = { checks: ['input-overhead'] as AuditCheckId[], reportedAt: REPORTED_AT }
    const confirmed = await prepare(directory, second, 'second', [
      { ...fixture('2', 'DIFF'), reference, confirmsDiff: true, confirming, inputOverhead: await signed('2', second, 6_501) },
      { ...fixture('3', 'SAME'), reference, confirmsDiff: true, confirming, inputOverhead: await signed('3', second, 0) },
    ], { sameCheck: filter })
    const [audit] = confirmed.prepared.audits as [PreparedModelAudit]
    assert.deepEqual(audit.results.map((result) => [result.agentId, result.verdict]), [[2n, VERIFIER_VERDICT.DIFF], [3n, VERIFIER_VERDICT.SAME]])
    const [confirmedDiff, cleared] = audit.evidence.results
    assert.equal(confirmedDiff?.confirmation?.sameCheck, 'input-overhead')
    assert.deepEqual(confirmedDiff?.flaggedBy, ['input-overhead'])
    assert.match(confirmedDiff?.verdictReason ?? '', /^input overhead check \(input-overhead-v1\): inflated input: signed \d+ input tokens where the model counts \d+ \(6501 more/)
    assert.equal(cleared?.confirmation?.sameCheck, null)
    assert.equal(cleared?.confirmation?.passedCheck, 'input-overhead')
    assert.deepEqual(confirmed.prepared.excluded, [])

    // A record whose backer is named as another seller than the one that signed its answer is never sent.
    const forged = await signed('2', first, 6_501)
    forged.crowd!.backers[0]!.peerId = peerIdOf(randomWallet())
    const refused = await prepare(directory, first, 'forged', [{ ...fixture('2', 'DIFF'), reference, inputOverhead: forged }])
    assert.deepEqual(refused.prepared.audits.flatMap((entry) => entry.results), [])
    assert.match(refused.prepared.excluded.map((entry) => entry.reason).join('\n'), /invalid audit evidence: .*input overhead check backing seller 1/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('explicit confirmation of an input-overhead flag does not fall back to questions-only SAME on a crowdless clean repeat', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    const signedCorroborated = (agentId: string, auditor: Wallet, overhead: number) =>
      signedInputOverhead({ audit: fixture(agentId, 'SAME'), auditor, overhead, backer: true })
    const signedCrowdlessClean = (agentId: string, auditor: Wallet) =>
      signedInputOverhead({ audit: fixture(agentId, 'SAME'), auditor, overhead: 0, backer: false })

    // First auditor flags agents 3 and 4 on input-overhead while their questions pass.
    const firstRun = await prepare(directory, first, 'first', [
      { ...fixture('3', 'DIFF'), reference, inputOverhead: await signedCorroborated('3', first, 6_501) },
      { ...fixture('4', 'DIFF'), reference, inputOverhead: await signedCorroborated('4', first, 6_501) },
    ])
    const firstAudit = firstRun.prepared.audits[0]!
    currentModelHash = firstAudit.modelHash
    const files = await publish(firstRun.evidenceDir, firstAudit)
    const events = [report(3n, VERIFIER_VERDICT.DIFF), report(4n, VERIFIER_VERDICT.DIFF)]
    const filter = sameCheckFilter({ events, auditor: second.address, reader: reader(files, firstAudit.evidenceHash) })

    // Explicit confirmation: agent 3 gets a corroborated clean repeat (clears); agent 4 gets a crowdless clean repeat
    // beside SAME questions (must stay UNDETERMINED / undecided confirmation, never questions-only SAME).
    const confirming = { checks: ['input-overhead'] as AuditCheckId[], reportedAt: REPORTED_AT }
    const crowdlessRecord = await signedCrowdlessClean('4', second)
    assert.equal(crowdlessRecord.outcome, 'clean')
    assert.equal(crowdlessRecord.crowd, undefined)
    const confirmed = await prepare(directory, second, 'second', [
      { ...fixture('3', 'SAME'), reference, confirmsDiff: true, confirming, inputOverhead: await signedCorroborated('3', second, 0) },
      { ...fixture('4', 'UNDETERMINED'), questionsVerdict: 'SAME', reference, confirmsDiff: true, confirming, inputOverhead: crowdlessRecord },
    ], { sameCheck: filter })
    const [audit] = confirmed.prepared.audits as [PreparedModelAudit]
    const byAgent = new Map(audit.results.map((entry) => [entry.agentId, entry.verdict]))
    const resultByAgent = new Map(audit.evidence.results.map((entry) => [entry.agentId, entry]))
    assert.equal(byAgent.get(3n), VERIFIER_VERDICT.SAME, 'corroborated clean repeat clears the waiting input-overhead flag')
    assert.equal(resultByAgent.get('3')?.confirmation?.passedCheck, 'input-overhead')
    assert.equal(byAgent.get(4n), VERIFIER_VERDICT.UNDETERMINED, 'crowdless clean repeat must NOT clear input-overhead via questions-only SAME')
    assert.equal(resultByAgent.get('4')?.confirmation?.passedCheck, undefined)
    assert.equal(resultByAgent.get('4')?.confirmation?.sameCheck, null)
    assert.deepEqual(confirmed.prepared.excluded, [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a waiting billing DIFF is read from the first auditor\'s signed evidence, and the confirmer\'s repeat confirms or clears it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    const honest: MockSellerBehaviour = { protocols: ['anthropic-messages'], cache: 'exact' }
    // From call 2 on, 1,500 input tokens more than the prompt: a hidden prompt that grows with the conversation.
    const inflating: MockSellerBehaviour = { ...honest, inflateInput: 1_500, inflateFrom: 2 }
    // A real billing check over sellers that sign their responses, with another seller of the model, signing its own
    // answer, backing the reference. Every run draws fresh nonces.
    const signed = (agentId: string, behaviour: MockSellerBehaviour) => signedBilling({ audit: fixture(agentId, 'SAME'), behaviour })
    // The first auditor: agents 2 and 3 bill input above the prompt; their questions pass.
    const firstRun = await prepare(directory, first, 'first', [
      { ...fixture('2', 'DIFF'), reference, billing: await signed('2', inflating) },
      { ...fixture('3', 'DIFF'), reference, billing: await signed('3', inflating) },
    ])
    const firstAudit = firstRun.prepared.audits[0]!
    assert.deepEqual(firstRun.prepared.excluded, [])
    assert.deepEqual(firstAudit.evidence.results.map((result) => [result.agentId, result.flaggedBy]), [['2', ['billing']], ['3', ['billing']]])
    currentModelHash = firstAudit.modelHash
    const files = await publish(firstRun.evidenceDir, firstAudit)
    const events = [report(2n, VERIFIER_VERDICT.DIFF), report(3n, VERIFIER_VERDICT.DIFF)]
    const filter = sameCheckFilter({ events, auditor: second.address, reader: reader(files, firstAudit.evidenceHash) })
    // The check that flagged is read from the published evidence, whose seller and backer signatures are checked first.
    const [read] = await filter(firstAudit.modelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['billing'])])
    assert.deepEqual(read?.kind === 'send' ? [read.confirmation.firstChecks, read.confirmation.sameCheck] : read, [['billing'], 'billing'])

    // The second auditor repeats the check on fresh nonces: agent 2 still bills above the prompt, agent 3 no longer does.
    const confirming = { checks: ['billing'] as AuditCheckId[], reportedAt: REPORTED_AT }
    const confirmed = await prepare(directory, second, 'second', [
      { ...fixture('2', 'DIFF'), reference, confirmsDiff: true, confirming, billing: await signed('2', inflating) },
      { ...fixture('3', 'SAME'), reference, confirmsDiff: true, confirming, billing: await signed('3', honest) },
    ], { sameCheck: filter })
    const [audit] = confirmed.prepared.audits as [PreparedModelAudit]
    assert.deepEqual(audit.results.map((result) => [result.agentId, result.verdict]), [[2n, VERIFIER_VERDICT.DIFF], [3n, VERIFIER_VERDICT.SAME]])
    const [confirmedDiff, cleared] = audit.evidence.results
    assert.equal(confirmedDiff?.confirmation?.sameCheck, 'billing')
    assert.deepEqual(confirmedDiff?.flaggedBy, ['billing'])
    assert.match(confirmedDiff?.verdictReason ?? '', /^billing check \(billing-v1\): billing: input billed above the prompt \(INFLATED_INPUT\)/)
    assert.equal(cleared?.confirmation?.sameCheck, null)
    assert.equal(cleared?.confirmation?.passedCheck, 'billing')
    assert.deepEqual(confirmed.prepared.excluded, [])

    // A record whose backer is named as another seller than the one that signed its answer is never sent.
    const forged = await signed('2', inflating)
    forged.crowd!.backers[0]!.peerId = peerIdOf(randomWallet())
    const refusedBacker = await prepare(directory, first, 'forged', [{ ...fixture('2', 'DIFF'), reference, billing: forged }])
    assert.deepEqual(refusedBacker.prepared.audits.flatMap((entry) => entry.results), [])
    assert.match(refusedBacker.prepared.excluded.map((entry) => entry.reason).join('\n'), /invalid audit evidence: .*billing check backing seller 1: its response is not signed by it/)

    // Nor is one whose stored usage is not the one the seller signed.
    const tampered = await signed('2', inflating)
    tampered.sessions[0]!.calls[3]!.usage!.totalInput -= 1_500
    const refusedUsage = await prepare(directory, first, 'tampered', [{ ...fixture('2', 'DIFF'), reference, billing: tampered }])
    assert.deepEqual(refusedUsage.prepared.audits.flatMap((entry) => entry.results), [])
    assert.match(refusedUsage.prepared.excluded.map((entry) => entry.reason).join('\n'), /invalid audit evidence: .*billing check session g1 call 4: its usage is not the one in its signed response/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a crowd count off the reference without a signed answer behind it cannot overturn the backing of a billing flag', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    // One genuine backer, and two counts off the reference that no signed exchange stands behind. Rejudged
    // with them, the record leaves the flag undecided: the reference is no longer backed.
    const inflating: MockSellerBehaviour = { protocols: ['anthropic-messages'], cache: 'exact', inflateInput: 1_500, inflateFrom: 2 }
    const billing = await signedBilling({ audit: fixture('2', 'SAME'), behaviour: inflating })
    assert.equal(billing.outcome, 'flag')
    validateBilling(structuredClone(billing), { auditedPeerId: peerIdOf(sellers[1]!), auditedService: MODEL })
    const backed = billing.crowd!.counts[0]!
    billing.crowd!.counts = [backed, backed + 2_000, backed + 2_000]
    const rejudged = judgeBillingCanary(billingCanaryInput(billing))
    assert.equal(rejudged.outcome, 'inconclusive')
    assert.ok(rejudged.findings.some((finding) => finding.code === 'REFERENCE_NOT_BACKED'))
    Object.assign(billing, { judgement: rejudged, outcome: rejudged.outcome, reason: rejudged.reason })
    assert.throws(() => validateBilling(structuredClone(billing), { auditedPeerId: peerIdOf(sellers[1]!), auditedService: MODEL }), /crowd/)

    // Nor is it accepted for submission.
    const refused = await prepare(directory, first, 'unsigned-billing-votes', [{ ...fixture('2', 'SAME'), reference, billing }])
    assert.deepEqual(refused.prepared.audits.flatMap((entry) => entry.results), [])
    assert.match(refused.prepared.excluded.map((entry) => entry.reason).join('\n'), /invalid audit evidence: .*billing check.*crowd/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a crowd count off the reference without a signed answer behind it cannot overturn the backing of an input overhead flag', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    // One genuine backer and the audited seller's own count, and one count off the reference, the same
    // as the seller's, that no signed exchange stands behind: two off it outvote the one on it.
    const overhead = await signedInputOverhead({ audit: fixture('3', 'SAME'), auditor: first, overhead: 6_501 })
    assert.equal(overhead.outcome, 'inflated')
    const own = overhead.seller[0]!.signedInputTokens!
    const tallied = inputOverheadCrowd([...overhead.crowd!.counts, own], overhead.reference.count!, INPUT_OVERHEAD_RULE, overhead.crowd!.requests, overhead.crowd!.backers)
    assert.deepEqual([tallied.agree, tallied.largestGroup, tallied.outvoted], [1, 2, true])
    Object.assign(overhead, { crowd: tallied, outcome: 'inconclusive', reason: inputOverheadCrowdObjection(tallied, overhead.reference.count!) })
    assert.throws(() => validateInputOverhead(structuredClone(overhead), { auditedPeerId: peerIdOf(sellers[2]!), auditedService: MODEL }), /crowd/)

    // Nor is it accepted for submission.
    const refused = await prepare(directory, first, 'unsigned-overhead-votes', [{ ...fixture('3', 'SAME'), reference, inputOverhead: overhead }])
    assert.deepEqual(refused.prepared.audits.flatMap((entry) => entry.results), [])
    assert.match(refused.prepared.excluded.map((entry) => entry.reason).join('\n'), /invalid audit evidence: .*input overhead check.*crowd/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('an input overhead crowd seller off the reference is bound to its own signed answer, at submission and when a confirmer reads it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    // One backer of the reference, and one more seller of the model off it, on another count than the audited seller's.
    const overhead = await signedInputOverhead({ audit: fixture('2', 'DIFF'), auditor: first, overhead: 6_501, offReference: 2_000 })
    assert.equal(overhead.outcome, 'inflated')
    assert.deepEqual([overhead.crowd!.agree, overhead.crowd!.measured, overhead.crowd!.others.length], [1, 3, 1])
    validateInputOverhead(structuredClone(overhead), { auditedPeerId: peerIdOf(sellers[1]!), auditedService: MODEL })
    assertSellerSignatures({ exchanges: [], inputOverhead: overhead })
    const accepted = await prepare(directory, first, 'signed-overhead-voter', [{ ...fixture('2', 'DIFF'), reference, inputOverhead: overhead }])
    assert.deepEqual(accepted.prepared.excluded, [])

    // The vote stored for another seller than the one that signed it is not sent.
    const renamed = structuredClone(overhead)
    renamed.crowd!.others[0]!.peerId = peerIdOf(randomWallet())
    const refused = await prepare(directory, first, 'renamed-overhead-voter', [{ ...fixture('2', 'DIFF'), reference, inputOverhead: renamed }])
    assert.deepEqual(refused.prepared.audits.flatMap((entry) => entry.results), [])
    assert.match(refused.prepared.excluded.map((entry) => entry.reason).join('\n'), /invalid audit evidence: .*input overhead check crowd seller 1 off the reference: its response is not signed by it/)

    // Its signed record renamed with it, the record reads as whole, but a confirmer reading the published evidence
    // finds the signature is not that seller's.
    const forged = structuredClone(renamed)
    forged.crowd!.others[0]!.request.responseAuth!.record!.sellerPeerId = forged.crowd!.others[0]!.peerId
    validateInputOverhead(structuredClone(forged), { auditedPeerId: peerIdOf(sellers[1]!), auditedService: MODEL })
    assert.throws(() => assertSellerSignatures({ exchanges: [], inputOverhead: forged }), /input overhead check: an answer in the evidence is not authenticated/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

/** A model no seller of the audited model serves. */
const UNRELATED_MODEL = 'unrelated-model'
/** The audited model under a vendor path: the same model by the rule sellers are admitted with. */
const MODEL_ALIAS = `vendor/${MODEL}`

/** A seller's stored evidence as a reader of it holds it: the record, the seller it is about and its reference's model. */
const storedEvidenceOf = (records: { inputOverhead?: InputOverheadV1; billing?: BillingV1 }, agentId: string) => ({
  ...records, target: { peerId: peerIdOf(sellers[Number(agentId) - 1]!), service: MODEL }, reference: { referenceModel: MODEL },
})

/**
 * Makes a stored crowd vote another seller's genuine answer to the same probe, asked as `service`: its
 * signed request names that model, its record is signed for that service by a key of its own, and the vote names both.
 */
function revoteCrowdVoter(voter: { peerId: string; service: string; request: { responseAuth?: unknown } }, service: string): void {
  const signer = randomWallet()
  const auth = voter.request.responseAuth as unknown as SignedAuth
  const request = decodeHttpRequest(Buffer.from(auth.signedPreimages!.requestBase64, 'base64'))
  const body = JSON.parse(new TextDecoder().decode(request.body)) as Record<string, unknown>
  auth.record.advertisedService = service
  auth.record.sellerPeerId = peerIdOf(signer)
  replaceSignedRequest(auth, encodeHttpRequest({ ...request, body: new TextEncoder().encode(JSON.stringify({ ...body, model: service })) }), signer)
  voter.peerId = peerIdOf(signer)
  voter.service = service
}

/**
 * A billing check made by the real check against the audit's seller behind a mock buyer proxy, as `signedBilling`
 * makes one, with `voters` as the other sellers its crowd asks: each a seller of its own service, billing as its
 * behaviour says and signing its own answers for that service.
 */
async function billingWithVoters(audit: FixtureAudit, behaviour: MockSellerBehaviour, voters: ReadonlyArray<{ service: string; behaviour: MockSellerBehaviour }>): Promise<BillingV1> {
  const peerId = peerIdOf(audit.seller)
  const entries = new Map([[peerId, { behaviour, wallet: { signer: audit.seller, peerId }, service: audit.service }]])
  for (const voter of voters) {
    const signer = randomWallet()
    entries.set(peerIdOf(signer), { behaviour: voter.behaviour, wallet: { signer, peerId: peerIdOf(signer) }, service: voter.service })
  }
  const proxy = mockBuyerProxy(entries)
  const ask = mockReferenceAsk()
  const screen = createBillingScreen<null>({
    gapMs: () => 0,
    pause: async () => {},
    sellers: [...entries].map(([id, entry]) => ({ peerId: id, service: entry.service })),
    reference: async (_settings, sanitizeProvider) => measureBillingReference({ ask, sanitizeProvider }),
    askAnswers: () => ask,
    proxyBaseUrl: 'http://127.0.0.1:8377',
    responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn: proxy.fetchFn,
  })
  return screen.check(
    { peerId, service: audit.service, serviceAliases: [], protocols: behaviour.protocols, pricing: MOCK_PRICES },
    null,
    { suppression: null, unsuppressed: false },
  )
}

test('an input overhead crowd vote genuinely signed for another model is refused at submission and when a confirmer reads it, as a backer or off the reference; one signed under another spelling of the audited model is accepted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    const audited = fixture('2', 'DIFF')
    const auditedPeerId = peerIdOf(sellers[1]!)
    // One backer of the reference and one seller off it, both of the audited model.
    const base = await signedInputOverhead({ audit: audited, auditor: first, overhead: 6_501, offReference: 2_000 })
    assert.equal(base.outcome, 'inflated')
    assert.deepEqual([base.crowd!.backers.length, base.crowd!.others.length], [1, 1])

    // Both votes asked under the audited model's vendor path: the same model, so the record stands.
    const alias = structuredClone(base)
    revoteCrowdVoter(alias.crowd!.backers[0]!, MODEL_ALIAS)
    revoteCrowdVoter(alias.crowd!.others[0]!, MODEL_ALIAS)
    assertSellerSignatures({ exchanges: [], inputOverhead: alias })
    validateInputOverhead(structuredClone(alias), { auditedPeerId, auditedService: MODEL })
    validateStoredChecks(storedEvidenceOf({ inputOverhead: structuredClone(alias) }, '2'), 'confirmer')
    const accepted = await prepare(directory, first, 'alias-overhead-votes', [{ ...audited, reference, inputOverhead: alias }])
    assert.deepEqual(accepted.prepared.excluded, [])
    assert.deepEqual(accepted.prepared.audits[0]!.evidence.results.map((result) => [result.agentId, result.flaggedBy]), [['2', ['input-overhead']]])

    // The same long text answered by a seller of another model, signed by it for that model: a genuine answer, but
    // no vote about the audited model, in either place a vote can change the tally.
    for (const slot of ['backers', 'others'] as const) {
      const unrelated = structuredClone(base)
      revoteCrowdVoter(unrelated.crowd![slot][0]!, UNRELATED_MODEL)
      assertSellerSignatures({ exchanges: [], inputOverhead: unrelated })
      assert.throws(() => validateStoredChecks(storedEvidenceOf({ inputOverhead: structuredClone(unrelated) }, '2'), 'confirmer'), /input overhead check/, slot)
      const refused = await prepare(directory, first, `unrelated-overhead-${slot}`, [{ ...audited, reference, inputOverhead: unrelated }])
      assert.deepEqual(refused.prepared.audits.flatMap((entry) => entry.results), [], slot)
      assert.match(refused.prepared.excluded.map((entry) => entry.reason).join('\n'), /invalid audit evidence: .*input overhead check/, slot)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a billing crowd vote genuinely signed for another model is refused at submission and when a confirmer reads it, as a backer or off the reference; one signed under another spelling of the audited model is accepted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    const auditedPeerId = peerIdOf(sellers[1]!)
    // From call 2 on, 1,500 input tokens more than the prompt; the crowd is asked one honest seller and one whose host
    // adds 2,000 tokens of its own, off the reference.
    const inflating: MockSellerBehaviour = { protocols: ['anthropic-messages'], cache: 'exact', inflateInput: 1_500, inflateFrom: 2 }
    const honest: MockSellerBehaviour = { protocols: ['openai-chat-completions'], cache: 'exact' }
    const offReference: MockSellerBehaviour = { ...honest, preamble: 2_000 }
    const run = async (backer: string, other: string) => {
      const billing = await billingWithVoters(fixture('2', 'SAME'), inflating, [{ service: backer, behaviour: honest }, { service: other, behaviour: offReference }])
      assert.deepEqual([billing.crowd?.backers.length, billing.crowd?.others.length], [1, 1], JSON.stringify(billing.crowd?.counts))
      assertSellerSignatures({ exchanges: [], billing })
      return billing
    }
    const audited = (billing: BillingV1) => ({ ...fixture('2', billing.outcome === 'flag' ? 'DIFF' : 'SAME'), reference, billing })

    // Both voters advertise and sign the audited model under its vendor path: the same model, so the record stands.
    const base = await run(MODEL, MODEL)
    const alias = await run(MODEL_ALIAS, MODEL_ALIAS)
    assert.deepEqual([...alias.crowd!.backers, ...alias.crowd!.others].map((voter) => voter.service), [MODEL_ALIAS, MODEL_ALIAS])
    validateBilling(structuredClone(alias), { auditedPeerId, auditedService: MODEL })
    validateStoredChecks(storedEvidenceOf({ billing: structuredClone(alias) }, '2'), 'confirmer')
    const accepted = await prepare(directory, first, 'alias-billing-votes', [audited(alias)])
    assert.deepEqual(accepted.prepared.excluded, [])

    // Live collection never asks a witness advertising an unrelated model.
    const liveFiltered = await billingWithVoters(fixture('2', 'SAME'), inflating, [{ service: UNRELATED_MODEL, behaviour: honest }, { service: MODEL, behaviour: offReference }])
    assert.deepEqual([liveFiltered.crowd?.backers.length, liveFiltered.crowd?.others.length], [0, 1])

    // A seller of another model answering the same first call, signed by it for that model: genuine, but no vote
    // about the audited model, in either place a vote can change the tally.
    for (const slot of ['backers', 'others'] as const) {
      const billing = structuredClone(base)
      const voter = billing.crowd![slot][0]!
      revoteCrowdVoter(voter, UNRELATED_MODEL)
      assertSellerSignatures({ exchanges: [], billing })
      assert.equal(voter.service, UNRELATED_MODEL)
      assert.equal(voter.request.responseAuth?.record?.advertisedService, UNRELATED_MODEL)
      assert.throws(() => validateBilling(structuredClone(billing), { auditedPeerId, auditedService: MODEL }), /billing check/, slot)
      assert.throws(() => validateStoredChecks(storedEvidenceOf({ billing: structuredClone(billing) }, '2'), 'confirmer'), /billing check/, slot)
      const refused = await prepare(directory, first, `unrelated-billing-${slot}`, [audited(billing)])
      assert.deepEqual(refused.prepared.audits.flatMap((entry) => entry.results), [], slot)
      assert.match(refused.prepared.excluded.map((entry) => entry.reason).join('\n'), /invalid audit evidence: .*billing check/, slot)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a billing report is read by the billing bits it names, also from a row that answers a KBF V2 report', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    const inflating: MockSellerBehaviour = { protocols: ['anthropic-messages'], cache: 'exact', inflateInput: 1_500, inflateFrom: 2 }
    // The first auditor clears a waiting questions DIFF on agent 2, and finds on the side that it overbills its input.
    const confirming = { checks: ['kbf'] as AuditCheckId[], reportedAt: Date.parse('2026-10-06T22:00:00.000Z') / 1_000 }
    const run = await prepare(directory, first, 'first', [{
      ...fixture('2', 'SAME'), reference, confirmsDiff: true, confirming, billing: await signedBilling({ audit: fixture('2', 'SAME'), behaviour: inflating }),
    }])
    const audit = run.prepared.audits[0]!
    assert.equal(audit.evidence.results[0]!.verdict, 'SAME', 'its answer to the KBF V2 report')
    currentModelHash = audit.modelHash
    // Each contract's evidence is a file of its own, with the verdict sent there.
    const sentToBilling = pruneAuditToKept(audit, audit.results.map((row) => ({ ...row, verdict: INTEGRITY_VERDICT.FAULT }) as GuardedRow), 'billing')
    const decideOn = async (published: PreparedModelAudit, checkFlags: number, flagsOf?: PublishedFlagReader['checkFlags']) => {
      const files = await publish(run.evidenceDir, published)
      const filter = sameCheckFilter({
        events: [{ ...report(2n, VERIFIER_VERDICT.DIFF), checkFlags }], auditor: second.address,
        reader: { ...reader(files, published.evidenceHash), ...(flagsOf ? { checkFlags: flagsOf, raisedFlags: raisedBillingFlags } : {}) },
      })
      return (await filter(audit.modelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['billing'])]))[0]
    }
    const billing = await decideOn(sentToBilling, integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL), billingCheckFlags)
    assert.deepEqual(billing?.kind === 'send' ? [billing.confirmation.firstChecks, billing.confirmation.sameCheck] : billing, [['billing'], 'billing'])
    // The billing check has no bit for a tokenizer mismatch: that report names nothing its evidence shows.
    const tokenizer = await decideOn(sentToBilling, integrityFlag(INTEGRITY_CHECK.TOKENIZER), billingCheckFlags)
    assert.match(tokenizer?.kind === 'hold' ? tokenizer.reason : '', /no flag of a check its report names/)
    // Nor may it name another bit the billing check can raise: its evidence proves the input bit alone.
    for (const bit of [INTEGRITY_CHECK.OUTPUT_OVERBILL, INTEGRITY_CHECK.IMPOSSIBLE_CACHE]) {
      const unproven = await decideOn(sentToBilling, integrityFlag(bit), billingCheckFlags)
      assert.match(unproven?.kind === 'hold' ? unproven.reason : '', /no flag of a check its report names/, `bit ${bit}`)
      const partly = await decideOn(sentToBilling, integrityFlag(bit) | integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL), billingCheckFlags)
      assert.match(partly?.kind === 'hold' ? partly.reason : '', /does not support every check its report names/, `bit ${bit} beside input`)
    }
    // Unreadable evidence behind another bit holds back nothing of the input bit, and everything of its own.
    const files = await publish(run.evidenceDir, sentToBilling)
    const readable = { ...reader(files, sentToBilling.evidenceHash), checkFlags: billingCheckFlags, raisedFlags: raisedBillingFlags }
    const other = randomWallet()
    const input = integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL)
    const cache = integrityFlag(INTEGRITY_CHECK.IMPOSSIBLE_CACHE)
    const beside = sameCheckFilter({
      events: [
        { ...report(2n, VERIFIER_VERDICT.DIFF), checkFlags: input },
        { ...report(2n, VERIFIER_VERDICT.DIFF, { auditor: other.address, transactionHash: `0x${'cd'.repeat(32)}`, logIndex: 5 }), checkFlags: cache },
      ],
      auditor: second.address,
      reader: { ...readable, modelAudits: async (filter, from) => (filter.auditor === first.address ? readable.modelAudits(filter, from) : []) },
    })
    const kinds = await beside(audit.modelHash, [input, input | cache].map((faultFlags) => ({ ...candidate(2n, VERIFIER_VERDICT.DIFF, ['billing']), faultFlags })))
    assert.deepEqual(kinds.map((decision) => decision?.kind), ['send', 'hold'])
    // On KBF V2 the same row is a SAME, so it never stands behind a DIFF there.
    const model = await decideOn(audit, modelCheckFlag('kbf'))
    assert.match(model?.kind === 'hold' ? model.reason : '', /its evidence gives agent 2 SAME, not DIFF/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a billing report whose evidence flagged only replies the buyer paid nothing for names no flag to confirm', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-'))
  try {
    const reference = referenceFixture(MODEL, 20)
    const kindAt = async (inputPrice: number) => {
      const inputOverhead = await signedInputOverhead({ audit: fixture('2', 'SAME'), auditor: first, overhead: 6_501, inputPrice })
      assert.equal(inputOverhead.outcome, 'inflated')
      const run = await prepare(directory, first, `first-${inputPrice}`, [{ ...fixture('2', 'DIFF'), reference, inputOverhead }])
      const audit = run.prepared.audits[0]!
      currentModelHash = audit.modelHash
      const sent = pruneAuditToKept(audit, audit.results.map((row) => ({ ...row, verdict: INTEGRITY_VERDICT.FAULT }) as GuardedRow), 'billing')
      const filter = sameCheckFilter({
        events: [{ ...report(2n, VERIFIER_VERDICT.DIFF), checkFlags: integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL) }], auditor: second.address,
        reader: { ...reader(await publish(run.evidenceDir, sent), sent.evidenceHash), checkFlags: billingCheckFlags, raisedFlags: raisedBillingFlags },
      })
      const [decision] = await filter(audit.modelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['input-overhead'])])
      return [decision?.kind, decision?.kind === 'hold' && /no flag of a check its report names/.test(decision.reason)]
    }
    assert.deepEqual([await kindAt(1), await kindAt(0)], [['send', false], ['hold', true]])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('waitingDiffs narrows mixed-check DIFF masks to only the check bits still below quorum', () => {
  currentModelHash = `0x${'11'.repeat(32)}`
  const third = randomWallet()
  const CHECK_A = 1 << 0
  const CHECK_B = 1 << 1
  // first reports checks A|B; second reports check A only => check A reached 2/2, only check B is still 1/2!
  const events: ReportEvent[] = [
    report(2n, VERIFIER_VERDICT.DIFF, { auditor: first.address, reporter: first.address, checkFlags: CHECK_A | CHECK_B, reports: 1, required: 2 }),
    report(2n, VERIFIER_VERDICT.DIFF, { auditor: second.address, reporter: second.address, checkFlags: CHECK_A, reports: 2, required: 2 }),
  ]
  const waiting = [...waitingDiffs(events, third.address).values()].flat()
  assert.equal(waiting.length, 1, 'only the report naming the still-pending check waits')
  assert.equal(waiting[0]!.auditor, first.address)
  assert.equal(waiting[0]!.checkFlags, CHECK_B, 'already-quorummed check A is masked out')
})

test('firstFlagReader distinguishes two ModelAudited events by the same auditor in one transaction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-multi-tx-'))
  try {
    const refA = referenceFixture(MODEL, 20)
    const firstBatch = await prepare(directory, first, 'batch-1', [{ ...fixture('2', 'DIFF', true), reference: refA }])
    const secondBatch = await prepare(directory, first, 'batch-2', [{ ...fixture('3', 'DIFF'), reference: refA }])
    const audit1 = firstBatch.prepared.audits[0]!
    const audit2 = secondBatch.prepared.audits[0]!
    currentModelHash = audit1.modelHash
    const files1 = await publish(firstBatch.evidenceDir, audit1)
    const files2 = await publish(secondBatch.evidenceDir, audit2)
    const cid1 = 'bafymultitxone'
    const cid2 = 'bafymultitxtwo'
    // Both submissions happened inside the same transaction `TX`:
    //   logIndex 1: ServiceAudited(agent 2) -> logIndex 2: ModelAudited(cid1)
    //   logIndex 5: ServiceAudited(agent 3) -> logIndex 6: ModelAudited(cid2)
    const multiReader: PublishedFlagReader = {
      modelAudits: async () => [
        { modelHash: currentModelHash, auditor: first.address, epoch: 7n, evidenceHash: audit1.evidenceHash, evidenceUri: `ipfs://${cid1}`, resultCount: 1, blockNumber: 10, logIndex: 2, transactionHash: TX },
        { modelHash: currentModelHash, auditor: first.address, epoch: 7n, evidenceHash: audit2.evidenceHash, evidenceUri: `ipfs://${cid2}`, resultCount: 1, blockNumber: 10, logIndex: 6, transactionHash: TX },
      ],
      fetchText: async (cidPath) => {
        const [cid, ...rest] = cidPath.split('/')
        const path = rest.map(decodeURIComponent).join('/')
        const text = cid === cid1 ? files1.get(path) : cid === cid2 ? files2.get(path) : undefined
        if (text === undefined) throw new Error(`not found: ${cidPath}`)
        return text
      },
      reportRound: async () => 0,
      blockTimestamp: async () => REPORTED_AT,
    }
    const events = [
      report(2n, VERIFIER_VERDICT.DIFF, { logIndex: 1 }),
      report(3n, VERIFIER_VERDICT.DIFF, { logIndex: 5 }),
    ]
    const decisions = await sameCheckFilter({ events, auditor: second.address, reader: multiReader })(currentModelHash, [
      candidate(2n, VERIFIER_VERDICT.DIFF, ['tokens']),
      candidate(3n, VERIFIER_VERDICT.DIFF, ['kbf']),
    ])
    assert.deepEqual(decisions.map((d) => d?.kind === 'send' ? [d.confirmation.evidenceUri, d.confirmation.sameCheck] : d), [
      [`ipfs://${cid1}`, 'tokens'],
      [`ipfs://${cid2}`, 'kbf'],
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('firstFlagReader holds a multi-check DIFF when its published evidence supports only one of the named pending checks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-partial-mask-'))
  try {
    const refA = referenceFixture(MODEL, 20)
    // Evidence supports only questions (bit 0), NOT randomness (bit 1).
    const firstBatch = await prepare(directory, first, 'batch-1', [{ ...fixture('2', 'DIFF'), reference: refA }])
    const audit1 = firstBatch.prepared.audits[0]!
    currentModelHash = audit1.modelHash
    const files1 = await publish(firstBatch.evidenceDir, audit1)
    const cid1 = 'bafypartialmask'
    const partialReader: PublishedFlagReader = {
      modelAudits: async () => [
        { modelHash: currentModelHash, auditor: first.address, epoch: 7n, evidenceHash: audit1.evidenceHash, evidenceUri: `ipfs://${cid1}`, resultCount: 1, blockNumber: 10, logIndex: 2, transactionHash: TX },
      ],
      fetchText: async (cidPath) => {
        const [, ...rest] = cidPath.split('/')
        const path = rest.map(decodeURIComponent).join('/')
        const text = files1.get(path)
        if (text === undefined) throw new Error(`not found: ${cidPath}`)
        return text
      },
      reportRound: async () => 0,
      blockTimestamp: async () => REPORTED_AT,
    }
    const CHECK_QUESTIONS = 1 << 0
    const CHECK_RANDOMNESS = 1 << 1
    // First auditor's on-chain report claims BOTH questions and randomness, but evidence only proves questions.
    const events = [
      report(2n, VERIFIER_VERDICT.DIFF, { logIndex: 1, checkFlags: CHECK_QUESTIONS | CHECK_RANDOMNESS }),
    ]
    // Confirming audit independently flags both questions and randomness: must hold so the unsupported randomness vote cannot reach quorum.
    const [decision] = await sameCheckFilter({ events, auditor: second.address, reader: partialReader })(currentModelHash, [
      candidate(2n, VERIFIER_VERDICT.DIFF, ['kbf', 'flips']),
    ])
    assert.equal(decision?.kind, 'hold')
    assert.match(decision?.kind === 'hold' ? decision.reason : '', /does not support every check its report names/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('unreadable evidence for one waiting DIFF check does not block confirming a separate check with valid evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-same-check-independent-'))
  try {
    const third = randomWallet()
    const refA = referenceFixture(MODEL, 20)
    // Auditor `first` published valid evidence proving `kbf` (bit 0) on agent 2.
    const validBatch = await prepare(directory, first, 'valid-kbf', [{ ...fixture('2', 'DIFF'), reference: refA }])
    const validAudit = validBatch.prepared.audits[0]!
    currentModelHash = validAudit.modelHash
    const validFiles = await publish(validBatch.evidenceDir, validAudit)
    const validCid = 'bafyvalidkbfcheck'
    const brokenTx = `0x${'bb'.repeat(32)}`

    const mixedReader: PublishedFlagReader = {
      modelAudits: async (filter) => {
        if (filter.auditor.toLowerCase() === first.address.toLowerCase()) {
          return [{
            modelHash: currentModelHash, auditor: first.address, epoch: 7n,
            evidenceHash: validAudit.evidenceHash, evidenceUri: `ipfs://${validCid}`,
            resultCount: 1, blockNumber: 10, logIndex: 2, transactionHash: TX,
          }]
        }
        return [{
          modelHash: currentModelHash, auditor: second.address, epoch: 7n,
          evidenceHash: `0x${'cc'.repeat(32)}`, evidenceUri: 'ipfs://bafymissingrandomness',
          resultCount: 1, blockNumber: 11, logIndex: 2, transactionHash: brokenTx,
        }]
      },
      fetchText: async (cidPath) => {
        const [cid, ...rest] = cidPath.split('/')
        const path = rest.map(decodeURIComponent).join('/')
        if (cid !== validCid) throw new Error('IPFS gateway 504')
        const text = validFiles.get(path)
        if (text === undefined) throw new Error(`not found: ${cidPath}`)
        return text
      },
      reportRound: async () => 0,
      blockTimestamp: async () => REPORTED_AT,
    }

    const CHECK_QUESTIONS = 1 << 0
    const CHECK_RANDOMNESS = 1 << 1
    // Two independent waiting DIFFs on agent 2: `first` flagged QUESTIONS (readable), `second` flagged RANDOMNESS (unreadable).
    const events = [
      report(2n, VERIFIER_VERDICT.DIFF, { auditor: first.address, reporter: first.address, checkFlags: CHECK_QUESTIONS, logIndex: 1, transactionHash: TX }),
      report(2n, VERIFIER_VERDICT.DIFF, { auditor: second.address, reporter: second.address, checkFlags: CHECK_RANDOMNESS, blockNumber: 11, logIndex: 1, transactionHash: brokenTx }),
    ]

    // 1. attachFirstFlags keeps the target for the readable QUESTIONS check while logging the unreadable RANDOMNESS report.
    const target: { agentId: bigint; service: string; waiting: Array<{ verdict: 'DIFF'; reports: number; required: number }>; ownReportedAt: null; firstChecks?: AuditCheckId[]; firstReportedAt?: number } = {
      agentId: 2n, service: MODEL, waiting: [{ verdict: 'DIFF' as const, reports: 1, required: 2 }], ownReportedAt: null,
    }
    const targets = new Map([[MODEL, new Map([['2', target]])]])
    const logs: string[] = []
    await attachFirstFlags(targets, { events, auditor: third.address, reader: mixedReader, now: REPORTED_AT + 2 * 3_600, log: (line) => logs.push(line) })
    assert.deepEqual(targets.get(MODEL)!.get('2')?.firstChecks, ['kbf'])
    assert.ok(logs.some((line) => line.includes('skipping one unreadable waiting DIFF')))

    // 2. sameCheckFilter lets third's DIFF on QUESTIONS send (disjoint from the unreadable RANDOMNESS report).
    const filter = sameCheckFilter({ events, auditor: third.address, reader: mixedReader })
    const [kbfDiff] = await filter(currentModelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['kbf'])])
    assert.equal(kbfDiff?.kind, 'send')
    assert.equal(kbfDiff?.kind === 'send' && kbfDiff.confirmation.sameCheck, 'kbf')

    // 3. A DIFF overlapping the unreadable RANDOMNESS check MUST still hold.
    const [overlapDiff] = await filter(currentModelHash, [candidate(2n, VERIFIER_VERDICT.DIFF, ['kbf', 'flips'])])
    assert.equal(overlapDiff?.kind, 'hold')

    // 4. A SAME (which would clear all checks) MUST still hold while any waiting report is unreadable.
    const [sameDecision] = await filter(currentModelHash, [candidate(2n, VERIFIER_VERDICT.SAME, [], ['kbf'])])
    assert.equal(sameDecision?.kind, 'hold')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a too-recent waiting DIFF on one check does not block confirming an already-fresh waiting DIFF on another check', () => {
  const peer = peerIdOf(sellers[1]!)
  const freshKbf: FirstFlag = { auditor: first.address, peerId: peer, evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt: REPORTED_AT, checks: ['kbf'] }
  const tooRecentFlips: FirstFlag = { auditor: second.address, peerId: peer, evidenceUri: `ipfs://${CID}`, evidenceHash: '0x2', reportedAt: REPORTED_AT + 7_000, checks: ['flips'] }
  // Audited at REPORTED_AT + 7_200: >= 1 hour after freshKbf, but only 200s after tooRecentFlips.
  const kbfConfirm = decide(
    { ...candidate(2n, VERIFIER_VERDICT.DIFF, ['kbf'], [], REPORTED_AT + 7_200), confirming: { checks: ['kbf'], reportedAt: REPORTED_AT } },
    [freshKbf, tooRecentFlips],
  )
  assert.equal(kbfConfirm.kind, 'send')
  assert.equal(kbfConfirm.kind === 'send' && kbfConfirm.confirmation.sameCheck, 'kbf')

  // A SAME would clear both checks, so the too-recent flips report MUST still block it.
  const sameBlocked = decide(
    candidate(2n, VERIFIER_VERDICT.SAME, [], ['kbf', 'flips'], REPORTED_AT + 7_200),
    [freshKbf, tooRecentFlips],
  )
  assert.equal(sameBlocked.kind, 'exclude')
  assert.equal(sameBlocked.kind === 'exclude' && sameBlocked.code, 'confirmation-not-fresh')
})

test('a too-recent billing report on one bit does not block confirming a fresh one on another, also when one test raised both', () => {
  const peer = peerIdOf(sellers[1]!)
  const input = integrityFlag(INTEGRITY_CHECK.INPUT_OVERBILL)
  const cache = integrityFlag(INTEGRITY_CHECK.IMPOSSIBLE_CACHE)
  const tokenizer = integrityFlag(INTEGRITY_CHECK.TOKENIZER)
  const waiting = (checks: AuditCheckId[], checkFlags: number, reportedAt: number): FirstFlag => (
    { auditor: first.address, peerId: peer, evidenceUri: `ipfs://${CID}`, evidenceHash: '0x1', reportedAt, checks, checkFlags }
  )
  const confirm = (check: AuditCheckId, faultFlags: number, firsts: FirstFlag[]) => {
    const confirming = { checks: [check], reportedAt: REPORTED_AT }
    const decision = decide({ ...candidate(2n, VERIFIER_VERDICT.DIFF, [check], [], REPORTED_AT + 7_200), confirming, faultFlags }, firsts, undefined, undefined, billingCheckFlags)
    return decision.kind === 'exclude' ? decision.code : decision.kind
  }
  // Two tests, and one test with two bits.
  assert.equal(confirm('tokens', tokenizer, [waiting(['tokens'], tokenizer, REPORTED_AT), waiting(['billing'], input, REPORTED_AT + 7_000)]), 'send')
  assert.equal(confirm('billing', cache, [waiting(['billing'], cache, REPORTED_AT), waiting(['billing'], input, REPORTED_AT + 7_000)]), 'send')
  // A FAULT that also names the too-recent bit would count for it too.
  assert.equal(confirm('billing', cache | input, [waiting(['billing'], cache, REPORTED_AT), waiting(['billing'], input, REPORTED_AT + 7_000)]), 'confirms-another-report')
})
