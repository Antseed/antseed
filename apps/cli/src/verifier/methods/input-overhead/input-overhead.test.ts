import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { encodeHttpResponse } from '@antseed/node'
import { VERIFIER_VERDICT } from '@antseed/node/payments'
import { flaggingChecks, passedChecks, validateStoredChecks, type AuditCheckId } from '../../audit-checks.js'
import { ConcurrencyLimiter, type AuditTaskLimiter } from '../../audit-concurrency.js'
import { settleAuditVerdict } from '../../close-call.js'
import { prepareAuditPublication } from '../../ipfs-publication.js'
import { validateAuditMatchesSummary } from '../../model-audit.js'
import { createReferenceRequestLimiter } from '../../model-reference.js'
import type { ModelVerificationTargetResult } from '../../model-run.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import { CONFIRMATION_MIN_DELAY_SECONDS, decide, type FirstFlag } from '../../same-check.js'
import { MODEL_TOKENIZER, PEER_ID, SERVICE, audit, referenceAsk, seller, signedRecord, signedRequestBase64 } from '../../seller-audit.test-support.js'
import { fixedSequence, type TokenizerPrecheckV1 } from '../tokens/tokenizer-precheck.js'
import type { SellerClock } from '../shared/seller-clock.js'
import { totalClock } from '../shared/seller-clock.test-support.js'
import { SIGNED_REQUEST_TRIES, signedRequestFailure, waitUnlessStopped } from '../shared/signed-seller-request.js'
import { ORDINARY_DOCUMENT_SHAPES, ordinaryDocumentSections } from '../shared/ordinary-text.js'
import { debugFailureDetail, sanitizeSellerRequest } from '../shared/stored-failure.js'
import {
  INPUT_OVERHEAD_RULE,
  createInputOverheadScreen,
  describeInputOverhead,
  generateInputOverheadText,
  inputOverheadCost,
  inputOverheadCrowd,
  inputOverheadFingerprint,
  inputOverheadPaidRequests,
  inputOverheadRequestCount,
  isInputOverheadText,
  measureInputOverheadReference,
  overLine,
  referenceCount,
  runInputOverhead,
  summarizeInputOverhead,
  validateInputOverhead,
  withinLine,
  type InputOverheadReferenceV1,
  type InputOverheadV1,
  inputOverheadPaid,
} from './input-overhead.js'
import { INPUT_OVERHEAD_CHECK, boundedProbeClock } from './method.js'

/** What the reference endpoint of the test support counts: the model's tokenizer plus its own fixed wrapper of 7 tokens. */
const referenceCount7 = (content: string): number => 7 + MODEL_TOKENIZER(content)

/** Whether a text is the run's long text, not one of the pre-check's short ones. */
const isLong = (content: string): boolean => content.length >= INPUT_OVERHEAD_RULE.textChars

/** The share of the model's count a seller that undercounts long texts signs. */
const UNDERCOUNT = 0.75

/** A seller that signs, for the n-th long text it is asked, what `asks[n]` gives; the short texts honestly. */
const longAsks = (...asks: Array<(content: string) => number>) => {
  let long = 0
  return (content: string): number => (isLong(content) ? asks[Math.min(long++, asks.length - 1)]!(content) : referenceCount7(content))
}

test('a seller that adds its own prompt of 6,501 tokens to every call passes the pre-check and is a DIFF for inflated input', async () => {
  // A seller that adds a hidden prompt of its own to every request and bills it: the pre-check's difference cancels it.
  const { result, evidence } = await audit({ usage: (content) => referenceCount7(content) + 6_501, inputOverhead: true })
  assert.equal(result.tokenizerPrecheck?.outcome, 'match')
  assert.equal(result.inputOverhead?.outcome, 'inflated')
  assert.ok((result.inputOverhead?.excessTokens ?? 0) >= 6_501)
  // A DIFF of its own: the seller still answers every question right.
  assert.equal(result.status, 'DIFF')
  assert.equal(result.questionsStatus, 'SAME')
  assert.deepEqual(flaggingChecks(evidence, result.questionsStatus!), ['input-overhead'])
  assert.equal(evidence.inputOverhead?.outcome, 'inflated')
  assert.match(describeInputOverhead(evidence.inputOverhead!), /^input overhead check \(input-overhead-v1\): inflated input: signed \d+ input tokens where the model counts \d+ \(6501 more/)
  assert.doesNotThrow(() => validateAuditMatchesSummary(evidence, result))
})

test('in an audit, an honest seller is clean on one ask of the long text backed by the other seller, and the verdict is the questions\'', async () => {
  const { result, evidence, precheckRequests, backerRequests } = await audit({ usage: referenceCount7, inputOverhead: true })
  assert.equal(result.status, 'SAME')
  assert.deepEqual(result.inputOverhead, { rule: INPUT_OVERHEAD_RULE.id, outcome: 'clean', corroborated: true })
  assert.equal(evidence.inputOverhead?.seller.length, 1)
  // Two pre-check requests and one long-text ask; the model's other seller is asked the long text once, to back it.
  assert.equal(precheckRequests.length, 3)
  assert.equal(backerRequests.filter(isLong).length, 1)
  assert.equal(evidence.inputOverhead?.crowd?.agree, 1)
  assert.equal(result.cost.pricedExchangeCount, 4)
  assert.doesNotThrow(() => validateInputOverhead(evidence.inputOverhead!, { auditedPeerId: PEER_ID, auditedService: SERVICE }))
  assert.deepEqual(passedChecks(evidence, result.questionsStatus!), ['tokens', 'input-overhead', 'kbf'])
})

test('a seller whose chat template adds a constant 125 tokens is clean on one ask of the long text, backed by the other seller: SAME', async () => {
  // A template larger than a short text's line, well within the long text's 1% plus 160 tokens.
  const { result, evidence, backerRequests } = await audit({ usage: (content) => referenceCount7(content) + 125, inputOverhead: true })
  assert.equal(result.tokenizerPrecheck?.outcome, 'match')
  assert.deepEqual(result.inputOverhead, { rule: INPUT_OVERHEAD_RULE.id, outcome: 'clean', corroborated: true })
  assert.equal(evidence.inputOverhead!.seller.length, 1)
  assert.equal(evidence.inputOverhead!.seller[0]!.signedInputTokens, evidence.inputOverhead!.reference.count! + 125)
  // The model's other seller counts like the reference: it backs the clean result, and the seller's own count is left out.
  assert.equal(evidence.inputOverhead!.crowd?.agree, 1)
  assert.equal(evidence.inputOverhead!.crowd?.measured, 1)
  assert.equal(backerRequests.filter(isLong).length, 1, 'the other seller is asked the long text once')
  assert.equal(result.status, 'SAME')
})

test('a seller that inflates one ask and undercounts the other is not clean: inflated, a DIFF, with the excess of the inflated ask', async () => {
  // +70,000 tokens on one ask and 0.75 times the model's count on the other: neither is within the line on both sides.
  for (const usage of [
    longAsks((content) => referenceCount7(content) + 70_000, (content) => Math.floor(referenceCount7(content) * UNDERCOUNT)),
    longAsks((content) => Math.floor(referenceCount7(content) * UNDERCOUNT), (content) => referenceCount7(content) + 70_000),
  ]) {
    const { result, evidence } = await audit({ usage, inputOverhead: true })
    const record = evidence.inputOverhead!
    assert.equal(record.outcome, 'inflated')
    assert.equal(record.seller.length, INPUT_OVERHEAD_RULE.sellerAsks)
    assert.equal(record.crowd?.agree, 1)
    // The summary holds only the asks over the line: never the undercounting one.
    assert.equal(result.inputOverhead?.excessTokens, 70_000)
    assert.equal(result.inputOverhead?.signedTokens, record.reference.count! + 70_000)
    assert.equal(result.status, 'DIFF')
    assert.deepEqual(flaggingChecks(evidence, result.questionsStatus!), ['input-overhead'])
    assert.match(describeInputOverhead(record), /\(70000 more, \+\d+(\.\d)?%\) on 1 of 2 asks \(none within the line\)/)
    assert.doesNotThrow(() => validateAuditMatchesSummary(evidence, result))
  }
})

test('the low side of the line is exact: 1% plus 160 tokens under the reference is clean, one more token under is not', async () => {
  const under = (extra: number) => (content: string) => referenceCount7(content) - (Math.floor(referenceCount7(content) / 100) + extra)
  const within = await audit({ usage: longAsks(under(160)), inputOverhead: true })
  assert.equal(within.evidence.inputOverhead!.outcome, 'clean')
  assert.equal(within.evidence.inputOverhead!.seller.length, 1)
  // Beside an ask over the line, an ask just outside the low side leaves the seller inflated.
  const outside = await audit({ usage: longAsks((content) => referenceCount7(content) + 70_000, under(161)), inputOverhead: true })
  assert.equal(outside.evidence.inputOverhead!.outcome, 'inflated')
  assert.equal(outside.result.inputOverhead?.excessTokens, 70_000)
  assert.equal(outside.result.status, 'DIFF')
})

test('a seller that only undercounts the long text is inconclusive: no crowd is asked, and the verdict is the questions\'', async () => {
  const { result, evidence, backerRequests } = await audit({
    usage: longAsks((content) => Math.floor(referenceCount7(content) * UNDERCOUNT)), inputOverhead: true,
  })
  const record = evidence.inputOverhead!
  assert.equal(record.outcome, 'inconclusive')
  assert.equal(record.reason, 'the seller signed fewer input tokens than the model counts, outside the line')
  assert.equal(record.seller.length, INPUT_OVERHEAD_RULE.sellerAsks)
  assert.equal(record.crowd, undefined)
  assert.equal(backerRequests.filter(isLong).length, 0)
  assert.deepEqual(result.inputOverhead, { rule: INPUT_OVERHEAD_RULE.id, outcome: 'inconclusive' })
  assert.equal(result.status, 'SAME', 'flag-only: no result never blocks a SAME')
  assert.doesNotThrow(() => validateInputOverhead(record, { auditedPeerId: PEER_ID, auditedService: SERVICE }))
})

test('in an audit, inflated input carries its numbers in the summary and costs what it asked', async () => {
  const { result, evidence, precheckRequests } = await audit({ usage: (content) => referenceCount7(content) + 6_501, inputOverhead: true })
  const record = evidence.inputOverhead!
  const reference = record.reference.count!
  assert.deepEqual(result.inputOverhead, {
    rule: INPUT_OVERHEAD_RULE.id, outcome: 'inflated', signedTokens: reference + 6_501, referenceTokens: reference,
    excessTokens: 6_501, excessPercent: Math.floor((6_501 * 1000) / reference) / 10,
  })
  // Two pre-check requests, two long-text asks; the other seller was asked once for the crowd and backs the reference.
  assert.equal(precheckRequests.length, 4)
  assert.equal(record.crowd?.agree, 1)
  assert.equal(inputOverheadRequestCount(record), 3)
  assert.equal(result.cost.pricedExchangeCount, 2 + 3)
  assert.doesNotThrow(() => validateInputOverhead(record, { auditedPeerId: PEER_ID, auditedService: SERVICE }))
})

// ── confirmations ────────────────────────────────────────────────────────────────────────────────

/** The waiting DIFF of another auditor that the input overhead check flagged, reported two hours ago. */
const REPORTED_AT = Math.floor(Date.now() / 1_000) - 7_200
const waiting: FirstFlag = {
  auditor: `0x${'a'.repeat(40)}`, peerId: PEER_ID, evidenceUri: 'ipfs://bafyexample', evidenceHash: `0x${'1'.repeat(64)}`, reportedAt: REPORTED_AT, checks: ['input-overhead'],
}

/** What the same-check decision does with an audit's result, its flags and passes read from its evidence. */
function answer(run: Awaited<ReturnType<typeof audit>>, confirming: boolean) {
  const decision = decide({
    agentId: 7n, serviceHash: `0x${'5'.repeat(64)}`, verdict: VERIFIER_VERDICT[run.result.status as 'SAME' | 'DIFF' | 'UNDETERMINED'],
    auditedAt: REPORTED_AT + CONFIRMATION_MIN_DELAY_SECONDS,
    flaggedBy: flaggingChecks(run.evidence, run.result.questionsStatus!), passedBy: passedChecks(run.evidence, run.result.questionsStatus!),
    ...(confirming ? { confirming: { checks: ['input-overhead'], reportedAt: REPORTED_AT } } : {}),
  }, [waiting])
  return [
    decision.kind,
    decision.kind === 'exclude' ? decision.code : decision.kind === 'send' ? decision.confirmation.sameCheck ?? decision.confirmation.passedCheck ?? null : null,
  ]
}

test('a confirmation of an input overhead DIFF repeats the check: still inflated confirms the DIFF, clean clears it', async () => {
  const confirming: AuditCheckId[] = ['input-overhead']
  const inflated = await audit({ usage: (content) => referenceCount7(content) + 6_501, inputOverhead: true, confirming, confirmingReportedAt: REPORTED_AT })
  assert.equal(inflated.result.status, 'DIFF')
  assert.ok(inflated.questionRequests.length > 0, 'its questions are asked too')
  assert.deepEqual(inflated.evidence.confirming, { checks: confirming, reportedAt: REPORTED_AT })
  assert.doesNotThrow(() => validateAuditMatchesSummary(inflated.evidence, inflated.result))
  assert.deepEqual(answer(inflated, true), ['send', 'input-overhead'])

  const clean = await audit({ usage: referenceCount7, inputOverhead: true, confirming, confirmingReportedAt: REPORTED_AT })
  assert.equal(clean.result.status, 'SAME')
  assert.equal(clean.result.outcomeReason, null)
  assert.doesNotThrow(() => validateAuditMatchesSummary(clean.evidence, clean.result))
  assert.deepEqual(answer(clean, true), ['send', 'input-overhead'])
})

test('a confirmation whose input overhead check did not decide is UNDETERMINED even beside SAME questions; only a corroborated clean repeat clears it; a first look answers nothing', async () => {
  // As a run settles it: an inconclusive or crowdless clean repeat never clears an input-overhead confirmation via questions-only SAME.
  const settled = (extra: Record<string, unknown>) => settleAuditVerdict({
    status: 'SAME', questionsStatus: 'SAME', parsedProbeCount: 40, confirming: ['input-overhead'],
    inputOverhead: { rule: INPUT_OVERHEAD_RULE.id, outcome: 'inconclusive' }, ...extra,
  } as unknown as ModelVerificationTargetResult)
  for (const extra of [
    {},
    { inputOverhead: { rule: INPUT_OVERHEAD_RULE.id, outcome: 'clean' } },
    { status: 'UNDETERMINED', questionsStatus: 'UNDETERMINED' },
    { tokenizerPrecheck: { rule: 'tokenizer-precheck-v1', outcome: 'mismatch' } },
  ]) {
    const result = settled(extra)
    assert.equal(result.status, 'UNDETERMINED', JSON.stringify(extra))
    assert.equal(result.outcomeReason?.code, 'confirmation_undecided')
    assert.match(result.outcomeReason?.summary ?? '', /the check this confirmation must repeat \(input-overhead\) did not decide/)
  }
  // Only a corroborated clean repeat clears an input-overhead confirmation to SAME.
  assert.equal(settled({ inputOverhead: { rule: INPUT_OVERHEAD_RULE.id, outcome: 'clean', corroborated: true } }).status, 'SAME')

  // A first look whose input overhead check did not decide (nobody backs the reference) neither confirms nor clears.
  const firstLook = await audit({ usage: (content) => referenceCount7(content) + 6_501, inputOverhead: true, backer: false })
  assert.equal(firstLook.evidence.inputOverhead?.outcome, 'inconclusive')
  assert.equal(firstLook.result.status, 'SAME')
  assert.deepEqual(answer(firstLook, false), ['exclude', 'repeated-test-open'])
  // A first look that flags it again, or passes it, answers it like any test a first look answers.
  const flagged = await audit({ usage: (content) => referenceCount7(content) + 6_501, inputOverhead: true })
  assert.deepEqual(answer(flagged, false), ['send', 'input-overhead'])
})

// ── one model's sellers ─────────────────────────────────────────────────────────────────────────

type Usage = (content: string, call: number) => number | Record<string, unknown> | null

/**
 * A model's sellers behind one buyer proxy, with the run's input overhead screen over them. Each seller signs the usage
 * its function gives (a number is `prompt_tokens`). `check` runs one seller's check.
 */
function market(sellers: Record<string, Usage>, options: {
  reference?: () => Promise<InputOverheadReferenceV1>
  /** The limiter every request waits for a slot of; four slots by default. */
  limiter?: AuditTaskLimiter
  crowdTimeLimitMs?: number
  /** Runs as a request reaches the buyer proxy, before the seller answers it. */
  onFetch?: (peer: string, content: string, call: number, signal: AbortSignal | undefined) => Promise<void> | void
} = {}) {
  const peers = Object.keys(sellers)
  const calls = new Map<string, string[]>(peers.map((peer) => [peer, []]))
  const signed = new Map<string, number | Record<string, unknown> | null>()
  const bodies = new Map<string, Uint8Array>()
  const fetchFn: typeof fetch = async (_url, init) => {
    const headers = new Headers(init?.headers)
    const requestId = headers.get('x-antseed-request-id')!
    bodies.set(requestId, init!.body as Uint8Array)
    const peer = headers.get('x-antseed-pin-peer')!
    const content = (JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as { messages: Array<{ content: string }> }).messages[0]!.content
    const call = calls.get(peer)!.push(content)
    await options.onFetch?.(peer, content, call, init?.signal ?? undefined)
    signed.set(requestId, sellers[peer]!(content, call))
    return Response.json({}, {
      headers: {
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': '100',
        'x-antseed-output-tokens': '10',
        'x-antseed-total-tokens': '110',
        'x-antseed-input-usd-per-million': '1',
        'x-antseed-output-usd-per-million': '2',
        'x-antseed-estimated-cost-usd': '0.00012',
      },
    })
  }
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified(input) {
      const tokens = signed.get(input.requestId)
      const body = tokens === null || tokens === undefined ? {} : { usage: typeof tokens === 'number' ? { prompt_tokens: tokens } : tokens }
      return {
        requestId: input.requestId,
        status: 'verified',
        responseAuth: signedRecord(input),
        signedPreimages: {
          encoding: 'antseed-http-codec-v1',
          signatureEncoding: 'antseed-response-auth-signing-v1',
          requestBase64: signedRequestBase64(input.requestId, bodies.get(input.requestId)),
          responseBase64: Buffer.from(encodeHttpResponse({
            requestId: input.requestId, statusCode: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(body)),
          })).toString('base64'),
          responseAuthSigningBase64: 'AA==',
          requestHash: `0x${'44'.repeat(32)}`,
          responseHash: `0x${'55'.repeat(32)}`,
        },
        failureReason: null,
      }
    },
    close() {},
  }
  const listed = peers.map((peerId) => ({ peerId, service: SERVICE }))
  const shared = {
    sellers: listed, proxyBaseUrl: 'http://127.0.0.1:8390', responseAuthReader, limiter: options.limiter ?? new ConcurrencyLimiter(4), fetchFn,
    ...(options.crowdTimeLimitMs !== undefined ? { crowdTimeLimitMs: options.crowdTimeLimitMs } : {}),
  }
  let referenceAsks = 0
  const unbacked: boolean[] = []
  const screen = createInputOverheadScreen<null>({
    ...shared,
    onUnbacked: (crowd) => unbacked.push(crowd.outvoted),
    reference: async () => {
      referenceAsks += 1
      return options.reference ? options.reference() : measureInputOverheadReference({ ask: referenceAsk() })
    },
  })
  const check = async (peerId: string, clock?: SellerClock): Promise<{ record: InputOverheadV1 }> => ({ record: await screen.check({ peerId, service: SERVICE }, null, clock) })
  /** The long-text asks a seller was sent. */
  const longAsked = (peerId: string): number => calls.get(peerId)!.filter(isLong).length
  return { check, ready: () => screen.ready(null), calls, longAsks: longAsked, unbacked, referenceAsks: () => referenceAsks }
}

/** The record holds, and its outcome is its own. */
function valid(record: InputOverheadV1, peerId: string): void {
  assert.doesNotThrow(() => validateInputOverhead(record, { auditedPeerId: peerId, auditedService: SERVICE }))
}

test('a seller that bills short texts honestly and adds 71% to a long one is inflated', async () => {
  // Within the line on the pre-check's short texts, so short texts alone would clear it; only the long text shows it.
  const longOnly: Usage = (content) => (isLong(content) ? Math.floor(referenceCount7(content) * 1.71) : referenceCount7(content))
  const sellers = market({ a: longOnly, b: referenceCount7 })
  const { record } = await sellers.check('a')
  assert.equal(record.outcome, 'inflated')
  assert.equal(sellers.longAsks('a'), INPUT_OVERHEAD_RULE.sellerAsks)
  assert.ok(summarizeInputOverhead(record).excessPercent! >= 70)
  valid(record, 'a')
})

test('an honest seller is clean on one ask of the long text, backed by the other seller, which is asked it once', async () => {
  const sellers = market({ a: referenceCount7, b: referenceCount7 })
  const { record } = await sellers.check('a')
  assert.equal(record.outcome, 'clean')
  assert.equal(record.reason, null)
  assert.equal(record.seller.length, 1)
  assert.equal(record.seller[0]!.signedInputTokens, record.reference.count)
  // The crowd holds only the other seller: a seller within the line never backs itself.
  assert.deepEqual(record.crowd?.counts, [record.reference.count])
  assert.deepEqual(record.crowd?.backers.map((backer) => backer.peerId), ['b'])
  assert.equal(sellers.referenceAsks(), 1)
  assert.equal(sellers.longAsks('b'), 1)
  assert.equal(sellers.longAsks('a'), 1)
  assert.equal(inputOverheadRequestCount(record), 2)
  valid(record, 'a')
  // A tampered record is refused: an unbacked crowd claimed clean, the requests of an undecided crowd beside a clean
  // outcome, and the audited seller itself stored as its own backer.
  const unbacked = structuredClone(record)
  unbacked.crowd = inputOverheadCrowd([record.reference.count! + 6_501], record.reference.count!, INPUT_OVERHEAD_RULE, [], [], [{ ...record.crowd!.backers[0]! }])
  assert.throws(() => validateInputOverhead(unbacked, { auditedPeerId: 'a', auditedService: SERVICE }))
  assert.throws(() => validateInputOverhead({ ...structuredClone(record), crowd: undefined, crowdRequests: [] }, { auditedPeerId: 'a', auditedService: SERVICE }), /stores the requests of a crowd/)
  const selfBacked = structuredClone(record)
  selfBacked.crowd!.backers = [{ peerId: 'a', service: SERVICE, request: structuredClone(record.seller[0]!) }]
  assert.throws(() => validateInputOverhead(selfBacked, { auditedPeerId: 'a', auditedService: SERVICE }), /is the audited seller/)
  // Without a valid signed crowd, a crowdless clean record stays valid as a lone-seller observation for its own
  // audit, but is NOT a clearing pass (passedChecks omits input-overhead and same-check refuses to clear a waiting flag).
  const finding = INPUT_OVERHEAD_CHECK.findings[0]!
  const crowdless = { ...structuredClone(record), crowd: undefined }
  valid(crowdless, 'a')
  assert.equal(finding.ofRecord(crowdless), 'inconclusive')
  assert.equal(finding.ofSummary(summarizeInputOverhead(crowdless)), 'inconclusive')
  assert.deepEqual(passedChecks({ exchanges: [], inputOverhead: crowdless }, 'SAME'), [])
  // Damaged checkpoints with malformed crowd/reference shapes stay total and never throw in ofRecord.
  assert.equal(finding.ofRecord({ outcome: 'clean', crowd: {} as never, reference: null as never, rule: null as never } as never), 'inconclusive')
  assert.equal(finding.ofRecord({ outcome: 'clean', crowd: { counts: [5000] } as never, reference: { count: 5000 } as never, rule: null as never } as never), 'inconclusive')
  assert.equal(finding.ofRecord(record), 'pass')
  assert.equal(finding.ofSummary(summarizeInputOverhead(record)), 'pass')
  assert.deepEqual(passedChecks({ exchanges: [], inputOverhead: record }, 'SAME'), ['input-overhead'])
  const crowdlessDecision = decide({
    agentId: 7n,
    serviceHash: `0x${'5'.repeat(64)}`,
    verdict: VERIFIER_VERDICT.SAME,
    auditedAt: REPORTED_AT + CONFIRMATION_MIN_DELAY_SECONDS,
    flaggedBy: [],
    passedBy: passedChecks({ exchanges: [], inputOverhead: crowdless }, 'SAME'),
  }, [waiting])
  assert.equal(crowdlessDecision.kind, 'exclude')
  assert.equal(crowdlessDecision.code, 'repeated-test-open')
  const corroboratedDecision = decide({
    agentId: 7n,
    serviceHash: `0x${'5'.repeat(64)}`,
    verdict: VERIFIER_VERDICT.SAME,
    auditedAt: REPORTED_AT + CONFIRMATION_MIN_DELAY_SECONDS,
    flaggedBy: [],
    passedBy: passedChecks({ exchanges: [], inputOverhead: record }, 'SAME'),
  }, [waiting])
  assert.equal(corroboratedDecision.kind, 'send')
  // An unbacked crowd stored with a clean outcome does not follow from it.
  const outvoted = structuredClone(record)
  outvoted.crowd = inputOverheadCrowd([], record.reference.count!)
  assert.throws(() => validateInputOverhead(outvoted, { auditedPeerId: 'a', auditedService: SERVICE }), /does not follow from its asks \(inconclusive\)/)
})

test('the screen measures the long text once, before any seller is checked, and every check uses it', async () => {
  const sellers = market({ a: referenceCount7, b: referenceCount7 })
  const measured = await sellers.ready()
  assert.ok(isInputOverheadText(measured.text))
  const { record } = await sellers.check('a')
  assert.equal(record.reference, measured)
  assert.equal(sellers.referenceAsks(), 1)
})

test('a seller whose chat template adds 30, 55 or 125 tokens, or 1% plus 160 under, is clean on the long text after one ask', async () => {
  for (const usage of [
    (content: string) => referenceCount7(content) + 30,
    (content: string) => referenceCount7(content) + 55,
    (content: string) => referenceCount7(content) + 125,
    (content: string) => referenceCount7(content) - (Math.floor(referenceCount7(content) / 100) + 160),
  ]) {
    const sellers = market({ a: usage, b: referenceCount7 })
    const { record } = await sellers.check('a')
    assert.equal(record.outcome, 'clean')
    assert.equal(record.seller.length, 1)
    // b backs it, asked the long text once.
    assert.equal(sellers.longAsks('b'), 1)
    assert.equal(record.crowd?.agree, 1)
    valid(record, 'a')
  }
})

test('a seller with large cache reads whose billed total is honest is clean, in the Messages and the Chat Completions shape', async () => {
  // Anthropic's `input_tokens` leaves the cache out; the buyer bills fresh + cache read + cache write.
  const messages: Usage = (content) => {
    const total = referenceCount7(content) + 55
    const cached = Math.floor(total * 0.9)
    return { input_tokens: total - cached - 4, cache_read_input_tokens: cached, cache_creation_input_tokens: 4 }
  }
  // Chat Completions' `prompt_tokens` holds the cached tokens already.
  const chat: Usage = (content) => {
    const total = referenceCount7(content) + 55
    return { prompt_tokens: total, prompt_tokens_details: { cached_tokens: total - 20 } }
  }
  for (const usage of [messages, chat]) {
    const sellers = market({ a: usage, b: referenceCount7 })
    const { record } = await sellers.check('a')
    assert.equal(record.outcome, 'clean')
    assert.equal(record.seller[0]!.cachedInput, true)
    valid(record, 'a')
  }
})

test('a seller over the line on every ask is inflated when another seller of the model counts like the reference', async () => {
  const sellers = market({ a: (content) => referenceCount7(content) + 6_501, b: (content) => referenceCount7(content) + 12 })
  const { record } = await sellers.check('a')
  assert.equal(record.outcome, 'inflated')
  assert.equal(record.reason, null)
  assert.equal(record.seller.length, INPUT_OVERHEAD_RULE.sellerAsks)
  assert.deepEqual([record.crowd!.agree, record.crowd!.measured, record.crowd!.outvoted], [1, 2, false])
  assert.equal(record.crowd!.backers[0]!.peerId, 'b')
  assert.equal(sellers.longAsks('b'), 1)
  valid(record, 'a')
  const summary = summarizeInputOverhead(record)
  assert.equal(summary.excessTokens, 6_501)
  assert.equal(summary.signedTokens! - summary.referenceTokens!, 6_501)
  assert.match(describeInputOverhead(record), /\(6501 more, \+\d+(\.\d)?%\) on each of 2 asks, over the line of 1% plus 160 tokens, while 1 of the model's other sellers counted within the line$/)
})

test('a seller that inflates one ask and undercounts the other is held against the crowd: inflated with a backer, inconclusive without', async () => {
  const mixed: Usage = (content, call) => (call === 1 ? referenceCount7(content) + 70_000 : Math.floor(referenceCount7(content) * UNDERCOUNT))
  const backed = market({ a: mixed, b: referenceCount7 })
  const { record } = await backed.check('a')
  assert.equal(record.outcome, 'inflated')
  assert.equal(summarizeInputOverhead(record).excessTokens, 70_000)
  assert.equal(backed.longAsks('b'), 1)
  valid(record, 'a')
  const alone = market({ a: mixed })
  const lone = await alone.check('a')
  assert.equal(lone.record.outcome, 'inconclusive')
  assert.match(lone.record.reason!, /no other seller of the model counted the long text within the line/)
  valid(lone.record, 'a')
})

test('a seller that only undercounts is inconclusive, and the model\'s other sellers are not asked', async () => {
  const sellers = market({ a: (content) => Math.floor(referenceCount7(content) * UNDERCOUNT), b: referenceCount7 })
  const { record } = await sellers.check('a')
  assert.equal(record.outcome, 'inconclusive')
  assert.equal(record.reason, 'the seller signed fewer input tokens than the model counts, outside the line')
  assert.equal(record.seller.length, INPUT_OVERHEAD_RULE.sellerAsks)
  assert.equal(record.crowd, undefined)
  assert.equal(sellers.calls.get('b')!.length, 0)
  assert.deepEqual(summarizeInputOverhead(record), { rule: INPUT_OVERHEAD_RULE.id, outcome: 'inconclusive' })
  valid(record, 'a')
  // A stored crowd, or one claimed undecided, for a seller that never went over the line is refused.
  const crowded = structuredClone(record)
  crowded.crowd = inputOverheadCrowd([record.seller[0]!.signedInputTokens], record.reference.count!)
  assert.throws(() => validateInputOverhead(crowded, { auditedPeerId: 'a', auditedService: SERVICE }), /stores a crowd for a seller that was neither over the line nor within it/)
  assert.throws(() => validateInputOverhead({ ...structuredClone(record), crowdRequests: [] }, { auditedPeerId: 'a', auditedService: SERVICE }), /stores the requests of a crowd/)
  // Nor may it claim to be clean, or inflated.
  assert.throws(() => validateInputOverhead({ ...structuredClone(record), outcome: 'clean' }, { auditedPeerId: 'a', auditedService: SERVICE }), /does not follow from its asks \(inconclusive\)/)
})

test('an inflated seller with nobody to back the reference is inconclusive, whether alone or outvoted', async () => {
  const alone = market({ a: (content) => referenceCount7(content) + 6_501 })
  const lone = await alone.check('a')
  assert.equal(lone.record.outcome, 'inconclusive')
  assert.match(lone.record.reason!, /no other seller of the model counted the long text within the line/)
  valid(lone.record, 'a')

  const outvoted = market({ a: (content) => referenceCount7(content) + 6_501, b: (content) => referenceCount7(content) + 6_510 })
  const crowded = await outvoted.check('a')
  // Another seller that adds about the same: the two agree off the reference, and nobody counts like it.
  assert.equal(crowded.record.outcome, 'inconclusive')
  assert.equal(crowded.record.crowd!.outvoted, true)
  assert.equal(crowded.record.crowd!.corroborated, false)
  valid(crowded.record, 'a')

  // Two sellers agree on a count off the reference's and outnumber the one that counts like it.
  const many = market({
    a: (content) => referenceCount7(content) + 6_501, b: (content) => referenceCount7(content) + 6_505, c: referenceCount7,
  })
  const outnumbered = await many.check('a')
  assert.equal(outnumbered.record.outcome, 'inconclusive')
  assert.equal(outnumbered.record.crowd!.outvoted, true)
  assert.match(outnumbered.record.reason!, /the reference is not what they serve/)
  assert.deepEqual(many.unbacked, [true])
  valid(outnumbered.record, 'a')
})

test('a clean result needs the crowd when other sellers exist, while a lone seller stays clean', async () => {
  // Within the line of the reference, but the model's only other seller counts 6,501 tokens more: nothing backs it.
  const unbacked = market({ a: referenceCount7, b: (content) => referenceCount7(content) + 6_501 })
  const alone = (await unbacked.check('a')).record
  assert.equal(alone.outcome, 'inconclusive', alone.reason ?? '')
  assert.ok(alone.crowd, 'the model\'s other sellers were not asked')
  assert.equal(alone.crowd.corroborated, false)
  valid(alone, 'a')

  // One other seller backs the reference, and two that agree off it outvote that one.
  const outvoting = market({
    a: referenceCount7, b: referenceCount7,
    c: (content) => referenceCount7(content) + 6_501, d: (content) => referenceCount7(content) + 6_505,
  })
  const outvoted = (await outvoting.check('a')).record
  assert.equal(outvoted.outcome, 'inconclusive', outvoted.reason ?? '')
  assert.equal(outvoted.crowd?.outvoted, true)
  valid(outvoted, 'a')

  // Another seller counts like the reference: clean, with that seller as the backer.
  const backing = market({ a: referenceCount7, b: referenceCount7 })
  const backed = (await backing.check('a')).record
  assert.equal(backed.outcome, 'clean', backed.reason ?? '')
  assert.ok(backed.crowd, 'the model\'s other sellers were not asked')
  assert.equal(backed.crowd.agree, 1)
  assert.equal(backed.crowd.backers[0]?.peerId, 'b')
  valid(backed, 'a')

  // The model's only seller has nobody to ask: clean on its own count.
  const lone = market({ a: referenceCount7 })
  const single = (await lone.check('a')).record
  assert.equal(single.outcome, 'clean', single.reason ?? '')
  assert.equal(single.crowd, undefined)
  valid(single, 'a')
})

test('one long-text ask over the line followed by one within it is clean', async () => {
  // The first long-text ask carries a hidden prompt, the second does not.
  const once: Usage = (content, call) => referenceCount7(content) + (call === 1 ? 6_501 : 0)
  const first = market({ a: once, b: referenceCount7 })
  const overOnce = await first.check('a')
  assert.equal(overOnce.record.outcome, 'clean')
  assert.equal(overOnce.record.seller.length, 2)
  // Within the line on its second ask: b backs it, its own counts left out of the crowd.
  assert.equal(first.longAsks('b'), 1)
  assert.equal(overOnce.record.crowd?.measured, 1)
  valid(overOnce.record, 'a')
})

test('without a reference count of the long text, a seller is inconclusive and is not asked', async () => {
  const sellers = market({ a: (content) => referenceCount7(content) + 6_501, b: referenceCount7 }, {
    reference: () => measureInputOverheadReference({ ask: async (contents) => ({ upstream: null, results: contents.map(() => ({ inputTokens: null, failure: 'refused' })) }) }),
  })
  const { record } = await sellers.check('a')
  assert.equal(record.outcome, 'inconclusive')
  assert.match(record.reason!, /no reference to compare with: request failed/)
  assert.equal(sellers.longAsks('a'), 0)
  valid(record, 'a')
})

test('two inflated checks share the long text, its reference and the crowd\'s vote', async () => {
  const sellers = market({
    a: (content) => referenceCount7(content) + 6_501, b: (content) => referenceCount7(content) + 9_000, c: referenceCount7,
  })
  const [a, b] = await Promise.all([sellers.check('a'), sellers.check('b')])
  assert.equal(sellers.referenceAsks(), 1)
  assert.equal(a.record.reference.text, b.record.reference.text)
  assert.deepEqual([a.record.outcome, b.record.outcome], ['inflated', 'inflated'])
  assert.equal(sellers.longAsks('c'), 1)
})

test('a stored record that does not follow from its signed responses is refused', async () => {
  const sellers = market({ a: (content) => referenceCount7(content) + 6_501, b: referenceCount7 })
  const { record } = await sellers.check('a')
  const check = (changed: InputOverheadV1, pattern: RegExp, context: Parameters<typeof validateInputOverhead>[1] = { auditedPeerId: 'a', auditedService: SERVICE }) => (
    assert.throws(() => validateInputOverhead(changed, context), pattern)
  )
  const copy = (): InputOverheadV1 => structuredClone(record)
  check({ ...copy(), outcome: 'clean' }, /does not follow from its asks \(inflated\)/)
  check({ ...copy(), rule: { ...record.rule, tokens: 32 } }, /unknown rule/)
  check({ ...copy(), reference: undefined as never }, /has no long text/)
  const counted = copy()
  counted.seller[1]!.signedInputTokens = record.reference.count!
  check(counted, /not the ones in its signed responses/)
  const referenced = copy()
  referenced.reference.count = record.seller[0]!.signedInputTokens
  check(referenced, /the reference's count does not follow from its asks/)
  const shorter = copy()
  shorter.reference.text = shorter.reference.text.slice(0, 100)
  check(shorter, /asks a text the rule does not/)
  const unbacked = copy()
  unbacked.crowd!.backers = []
  check(unbacked, /holds the signed answers of 0/)
  const self = copy()
  self.crowd!.backers[0]!.peerId = 'a'
  check(self, /is the audited seller/)
  const fewer = copy()
  fewer.seller.pop()
  check(fewer, /asked the seller fewer times than the rule asks/)
})

// ── the rule ─────────────────────────────────────────────────────────────────────────────────────

test('the line is 1% of the reference\'s count plus 160 tokens, exactly, on both sides', () => {
  assert.equal(overLine(5_210, 5_000), false)
  assert.equal(overLine(5_211, 5_000), true)
  assert.equal(withinLine(5_210, 5_000), true)
  assert.equal(withinLine(5_211, 5_000), false)
  assert.equal(withinLine(4_790, 5_000), true)
  assert.equal(withinLine(4_789, 5_000), false)
  assert.equal(overLine(12_170 + 281, 12_170), false)
  assert.equal(overLine(12_170 + 282, 12_170), true)
  // Below the reference is never over the line, but is within it only up to the line.
  assert.equal(overLine(1, 5_000), false)
  assert.equal(withinLine(1, 5_000), false)
  assert.equal(withinLine(Math.floor(5_000 * UNDERCOUNT), 5_000), false)
  // A constant addition of 6,501 tokens is over on any text; a template of 125 is within on the long text.
  assert.equal(overLine(46 + 6_501, 46), true)
  assert.equal(overLine(46 + 160, 46), false)
  assert.equal(overLine(46 + 161, 46), true)
  assert.equal(withinLine(5_000 + 125, 5_000), true)
})

test('the reference\'s count is the largest of its asks when they agree within the line, from one provider', () => {
  const ask = (inputTokens: number | null, provider: string | null = 'Provider-A') => ({ inputTokens, cachedInput: false, provider })
  assert.deepEqual(referenceCount([ask(5_000), ask(5_040)]), { count: 5_040, failure: null })
  assert.deepEqual(referenceCount([ask(5_000), ask(5_200)]), { count: 5_200, failure: null })
  assert.equal(referenceCount([ask(5_000), ask(5_300)]).count, null)
  assert.equal(referenceCount([ask(5_000), ask(null)]).count, null)
  assert.equal(referenceCount([ask(5_000)]).count, null)
  assert.match(referenceCount([ask(5_000), ask(5_000, 'Provider-B')]).failure!, /more than one provider/)
})

test('the crowd backs the reference only with a seller within its line, and two sellers that agree off it outvote one that backs it', () => {
  const tally = (counts: Array<number | null>) => {
    const crowd = inputOverheadCrowd(counts, 5_000)
    return [crowd.agree, crowd.largestGroup, crowd.corroborated, crowd.outvoted]
  }
  assert.deepEqual(tally([11_501, 5_010]), [1, 1, true, false])
  assert.deepEqual(tally([11_501, null]), [0, 1, false, false])
  assert.deepEqual(tally([11_501, 11_501, 5_000]), [1, 2, true, true])
  assert.deepEqual(tally([11_501, 11_501, 5_000, 4_990]), [2, 2, true, false])
  // A seller well below the reference does not back it.
  assert.deepEqual(tally([11_501, 2_000]), [0, 1, false, false])
})

test('the long text is fresh, long enough, accepted whole by the probe guard, and about 5,000 to 7,500 tokens', () => {
  const texts = Array.from({ length: 20 }, () => generateInputOverheadText())
  assert.equal(new Set(texts).size, texts.length)
  for (const text of texts) {
    assert.ok(isInputOverheadText(text), text.slice(0, 80))
    assert.ok(text.length < Math.floor(INPUT_OVERHEAD_RULE.textChars * 1.5) + 1_000)
  }
  // On the stand-in tokenizer of four characters a token: a line of 1% plus 160 tokens leaves about 210 tokens of room.
  const tokens = referenceCount7(texts[0]!)
  assert.ok(tokens >= 5_000, String(tokens))
})

/** The substring of `length` characters found in the most of `texts`, and in how many (each text counted once). */
function mostShared(texts: readonly string[], length: number): { substring: string; count: number } {
  const seen = new Map<string, number>()
  for (const text of texts) {
    const own = new Set<string>()
    for (let start = 0; start + length <= text.length; start += 1) own.add(text.slice(start, start + length))
    for (const piece of own) seen.set(piece, (seen.get(piece) ?? 0) + 1)
  }
  let worst = { substring: '', count: 0 }
  for (const [substring, count] of seen) if (count > worst.count) worst = { substring, count }
  return worst
}

/** The most texts that share one opening, or one closing, of `length` characters. */
function mostSharedEnds(texts: readonly string[], length: number): { opening: number; closing: number } {
  const most = (ends: string[]): number => Math.max(0, ...[...new Set(ends)].map((end) => ends.filter((other) => other === end).length))
  return { opening: most(texts.map((text) => text.slice(0, length))), closing: most(texts.map((text) => text.slice(-length))) }
}

/**
 * The shape of a long text: which entry markers it repeats at least ten times across its lines (each line is validated
 * separately by the probe guard): table cells (`|`), list bullets, `Label: ` headers and log stamps (`hh:mm:ss`). A
 * text with none of them is prose.
 */
function entryShape(text: string): string {
  const markers: Array<[string, RegExp]> = [
    ['table', /\|/g],
    ['list', / (?:-|\*|•) /g],
    ['header', /\b[A-Z][A-Za-z]+: /g],
    ['log', /\b\d{2}:\d{2}:\d{2}\b/g],
  ]
  const shape = markers.filter(([, pattern]) => (text.match(pattern) ?? []).length >= 10).map(([name]) => name)
  return shape.length > 0 ? shape.join('+') : 'prose'
}

test('generated long texts vary in framing, length and structure with no 24-character substring shared by more than two of fifty seeds', () => {
  // Check five independent 50-seed batches (250 texts) so the bound holds across the generator, not one seed set.
  for (let batch = 0; batch < 5; batch += 1) {
    const texts = Array.from({ length: 50 }, (_, index) => generateInputOverheadText(fixedSequence(batch * 50 + index + 1)))
    for (const text of texts) assert.ok(isInputOverheadText(text), text.slice(0, 80))
    // A wrapper every run sends is a fingerprint a seller can match to answer the check apart from its buyers.
    const shared = mostShared(texts, 24)
    assert.ok(shared.count <= 2, `batch ${batch}: ${JSON.stringify(shared.substring)} is in ${shared.count} of 50 long texts`)
    const ends = mostSharedEnds(texts, 16)
    assert.ok(ends.opening <= 2, `batch ${batch}: one 16-character opening starts ${ends.opening} of 50 long texts`)
    assert.ok(ends.closing <= 2, `batch ${batch}: one 16-character closing ends ${ends.closing} of 50 long texts`)
    const openings = new Set(texts.map((text) => text.slice(0, 16)))
    assert.ok(openings.size >= 4, `batch ${batch}: ${openings.size} distinct openings`)
    const shapes = new Set(texts.map(entryShape))
    assert.ok(shapes.size >= 4, `batch ${batch}: the long texts take ${shapes.size} entry shape(s): ${[...shapes].join(', ')}`)
    // Target length spans a wide range (minChars to 1.5 * minChars) so length alone cannot recognise the check.
    const lengths = texts.map((text) => text.length)
    const spread = Math.max(...lengths) - Math.min(...lengths)
    assert.ok(spread >= 5_000, `batch ${batch}: length spread ${spread} is too narrow (${Math.min(...lengths)}..${Math.max(...lengths)})`)
    // Not every document ends with a question mark or a fixed lead word.
    const lastLines = texts.map((text) => text.split('\n').at(-1)!)
    const questions = lastLines.filter((line) => line.endsWith('?')).length
    assert.ok(questions > 0 && questions < texts.length, `batch ${batch}: ${questions} of 50 end with a question mark`)
    const leadPattern = /^(Briefly|Quickly|Question|Also|Then|Now|Finally|Lastly|Please|Next), .*\?$/
    assert.ok(lastLines.filter((line) => !leadPattern.test(line)).length >= 25, `batch ${batch}: too many closings share one question pattern`)
  }
  // Rules fingerprint pins every document shape (all twelve) so editing any shape moves the compat rules hash.
  const fp = inputOverheadFingerprint()
  const samples = fp['sampleTexts'] as Array<[number, number, number, string]>
  assert.equal(samples.length, ORDINARY_DOCUMENT_SHAPES)
  assert.deepEqual(samples.map(([shape]) => shape), Array.from({ length: ORDINARY_DOCUMENT_SHAPES }, (_, shape) => shape))
  assert.equal(new Set(samples.map(([, , , hash]) => hash)).size, ORDINARY_DOCUMENT_SHAPES)
  // Pin one hash across 200 seeded texts so an edit to any of the 18 closing branches or 9 shapes is caught here.
  const sweep = createHash('sha256')
  for (let seed = 1; seed <= 200; seed += 1) sweep.update(generateInputOverheadText(fixedSequence(seed))).update('\0')
  assert.equal(sweep.digest('hex'), 'ce33952193eeed5527f936e28efe426f23a7610e428715296d5e66e084cc6022')
})

/** A line's grammar: each run of letters a word (W), each run of digits a number (N), each run of space one space. */
const lineStructure = (line: string): string => line.replace(/[A-Za-z]+/g, 'W').replace(/\d+/g, 'N').replace(/\s+/g, ' ')

/** A line's template: its grammar with each run of words one word, so only its fields and punctuation are left. */
const collapsedStructure = (line: string): string => lineStructure(line).replace(/(?:W )+W/g, 'W')

/** The share of the lines taken by the most frequent value, and the number of distinct values. */
function mostCommonShare(values: readonly string[]): { share: number; value: string; distinct: number } {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  let top: [string, number] = ['', 0]
  for (const entry of counts) if (entry[1] > top[1]) top = entry
  return { share: top[1] / values.length, value: top[0], distinct: counts.size }
}

test('each generated long text varies structure across multiple distinct sections so no single line grammar dominates a document', () => {
  const texts = Array.from({ length: 50 }, (_, index) => generateInputOverheadText(fixedSequence(index + 1)))
  texts.forEach((text, index) => {
    const seed = index + 1
    assert.ok(isInputOverheadText(text), `seed ${seed}: ${text.slice(0, 80)}`)
    const lines = text.split('\n')
    const exact = mostCommonShare(lines.map(lineStructure))
    assert.ok(exact.share <= 0.15, `seed ${seed}: one line grammar ${JSON.stringify(exact.value)} covers ${(exact.share * 100).toFixed(1)}% of ${lines.length} lines`)
    const collapsed = mostCommonShare(lines.map(collapsedStructure))
    assert.ok(collapsed.share <= 0.20, `seed ${seed}: one line template ${JSON.stringify(collapsed.value)} covers ${(collapsed.share * 100).toFixed(1)}% of ${lines.length} lines`)
    assert.ok(exact.distinct >= 15, `seed ${seed}: only ${exact.distinct} distinct line grammars`)
  })
})

test('each generated long text has four to six sections, none of them the same shape', () => {
  for (let seed = 1; seed <= 50; seed += 1) {
    const sections = ordinaryDocumentSections(fixedSequence(seed))
    assert.ok(sections.length >= 4 && sections.length <= 6, `seed ${seed}: ${sections.length} sections`)
    assert.equal(new Set(sections).size, sections.length, `seed ${seed}: a section shape repeats in ${sections.join(', ')}`)
    for (const shape of sections) assert.ok(Number.isInteger(shape) && shape >= 0 && shape < ORDINARY_DOCUMENT_SHAPES, `seed ${seed}: shape ${shape}`)
  }
})

// ── recorded sellers ────────────────────────────────────────────────────────────────────────────

test('every seller in the recorded audits would be within the line on the long text: its overhead over the reference is', async () => {
  // The golden audits' pre-check records: real counts, the reference's beside each seller's. What a seller signs above
  // or below the reference on a short text is its chat template, the same on any text: on a long text of the rule's
  // least size it must be within the line, on both sides, so the check would call it clean on its first ask.
  // The compiled test runs from `dist`; the recorded files stay in `src`.
  const directory = fileURLToPath(new URL('../../../../src/verifier/fixtures/audit-golden/records/', import.meta.url))
  const files = (await readdir(directory)).filter((file) => file.startsWith('tokenizerPrecheck-'))
  assert.ok(files.length > 0)
  const long = 5_000
  /** Each count the seller signed above the reference's count of the same text, where the reference gave one count. */
  const overheads = (record: TokenizerPrecheckV1, asks: TokenizerPrecheckV1['rounds'][number]['seller']): number[] => record.rounds.flatMap((round) => {
    if (round.reference?.delta == null) return []
    const one = (values: Array<number | null | undefined>): number | null => (values.every((value) => value === values[0]) && typeof values[0] === 'number' ? values[0] : null)
    const a = one(round.reference.asks.map((ask) => ask.baseTokens))
    const ab = one(round.reference.asks.map((ask) => ask.probedTokens))
    return asks.flatMap((pair) => [
      ...(a !== null && typeof pair.base?.signedInputTokens === 'number' ? [pair.base.signedInputTokens - a] : []),
      ...(ab !== null && typeof pair.probed?.signedInputTokens === 'number' ? [pair.probed.signedInputTokens - ab] : []),
    ])
  })
  let honest = 0
  for (const file of files) {
    const record = JSON.parse(await readFile(join(directory, file), 'utf8')) as TokenizerPrecheckV1
    const sellers: Array<[string, TokenizerPrecheckV1['rounds'][number]['seller']]> = [
      // A seller the pre-check found counting with another tokenizer is no honest seller; its backers are.
      ...(record.outcome !== 'mismatch' ? [[file, record.rounds.flatMap((round) => round.seller)] as [string, TokenizerPrecheckV1['rounds'][number]['seller']]] : []),
      ...(record.crowd?.backers ?? []).map((backer): [string, TokenizerPrecheckV1['rounds'][number]['seller']] => [`${file}: backer ${backer.peerId}`, [backer.ask]]),
    ]
    for (const [name, asks] of sellers) {
      const counted = overheads(record, asks)
      assert.ok(counted.length > 0, name)
      honest += 1
      for (const overhead of counted) {
        assert.equal(overLine(long + overhead, long), false, `${name}: +${overhead}`)
        assert.equal(withinLine(long + overhead, long), true, `${name}: ${overhead}`)
      }
    }
  }
  assert.ok(honest >= 3, String(honest))
})

test('waiting for a slow seller of the crowd does not use up the audited seller\'s total time', async () => {
  const clock = totalClock()
  // The audited seller answers at once, over the line; the other seller of the model takes 300ms, well within the
  // crowd's own time, while only 50ms of the audited seller's total time are left by then.
  const sellers = market({ a: (content) => referenceCount7(content) + 6_501, b: referenceCount7 }, {
    crowdTimeLimitMs: 5_000,
    onFetch: async (peer, _content, _call, signal) => {
      if (peer !== 'b') return
      clock.leave(50)
      await waitUnlessStopped(300, signal)
    },
  })
  try {
    const { record } = await sellers.check('a', clock)
    assert.equal(clock.signal.aborted, false, 'the crowd\'s wait ran on the audited seller\'s total time')
    assert.ok(clock.offClockWaits > 0, 'the crowd\'s wait is not off the audit\'s clock')
    assert.equal(record.outcome, 'inflated', record.reason ?? '')
    assert.equal(record.crowd!.backers[0]!.peerId, 'b')
    valid(record, 'a')
  } finally {
    clock.dispose()
  }
})

test('a crowd request still waiting for a slot of the limiter when the crowd\'s time runs out is never sent nor counted', async () => {
  const limiter = new ConcurrencyLimiter(1)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  // Once the audited seller's last ask is out, other work takes the limiter's only slot and keeps it.
  const sellers = market({ a: (content) => referenceCount7(content) + 6_501, b: referenceCount7 }, {
    limiter,
    crowdTimeLimitMs: 100,
    onFetch: (peer, _content, call) => {
      if (peer === 'a' && call === INPUT_OVERHEAD_RULE.sellerAsks) void limiter.run(() => held)
    },
  })
  const { record } = await sellers.check('a')
  assert.equal(record.outcome, 'inconclusive')
  assert.match(record.reason!, /no other seller of the model counted the long text/)
  assert.deepEqual(record.crowd?.counts.filter((value) => value === null), [null])
  // Only the audited seller's own asks left the limiter: the queued crowd request is no request sent, nor one without a cost.
  assert.deepEqual(record.crowd?.requests, [])
  assert.equal(record.crowdRequests, undefined, JSON.stringify(record.crowdRequests))
  assert.equal(inputOverheadRequestCount(record), INPUT_OVERHEAD_RULE.sellerAsks)
  assert.equal(inputOverheadCost(record).pricedExchangeCount, INPUT_OVERHEAD_RULE.sellerAsks)
  assert.equal(inputOverheadCost(record).missingCostExchangeCount, 0)
  valid(record, 'a')
  // The slot comes free after the crowd's time: the queued request is dropped, not sent late.
  release()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(sellers.calls.get('b')!.length, 0, 'a crowd request was sent after the crowd\'s time ran out')
})

test('an audited seller ask stopped while waiting for the limiter stays in evidence but is omitted from paid request cost totals', async () => {
  const limiter = new ConcurrencyLimiter(1)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  const sellers = market({ a: referenceCount7, b: referenceCount7 }, { limiter })
  await sellers.ready()
  // Other work holds the limiter's only slot while the audited seller's first ask waits for it.
  const holding = limiter.run(() => held)
  const stop = new AbortController()
  const clock: SellerClock = { signal: stop.signal, start: () => stop.signal, finish: () => {} }
  const checked = sellers.check('a', clock)
  await new Promise((resolve) => setTimeout(resolve, 20))
  stop.abort(new Error('the audit was stopped'))
  // The slot comes free after the stop: the queued ask is dropped, never sent.
  release()
  await holding
  const { record } = await checked
  assert.equal(record.outcome, 'inconclusive')
  // Kept, so the record says why it is inconclusive, but it never left the limiter.
  assert.equal(record.seller.length, 1)
  assert.equal(record.seller[0]!.requestIds.length, 0)
  assert.deepEqual(inputOverheadPaidRequests(record), [])
  assert.equal(inputOverheadRequestCount(record), 0)
  assert.equal(inputOverheadCost(record).pricedExchangeCount, 0)
  assert.equal(inputOverheadCost(record).missingCostExchangeCount, 0)
  valid(record, 'a')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(sellers.calls.get('a')!.length, 0, 'an ask stopped in the limiter\'s queue was sent')
})

test('concurrent crowds share a seller\'s own first ask while it is still out: the slow seller is asked the long text once', async () => {
  let firstOut: () => void = () => {}
  const out = new Promise<void>((resolve) => { firstOut = resolve })
  // c counts like the reference, but its own first ask takes 200ms; a and b bill a prompt of their own and need the crowd.
  const sellers = market({
    a: (content) => referenceCount7(content) + 6_501, b: (content) => referenceCount7(content) + 9_000, c: referenceCount7,
  }, {
    limiter: new ConcurrencyLimiter(8),
    onFetch: async (peer, content, call, signal) => {
      if (peer !== 'c' || call !== 1 || !isLong(content)) return
      firstOut()
      await waitUnlessStopped(200, signal)
    },
  })
  await sellers.ready()
  const own = sellers.check('c')
  // a and b reach their crowds while c's own first ask is still out.
  await out
  const [a, b, c] = await Promise.all([sellers.check('a'), sellers.check('b'), own])
  // c is within the line, but its only other sellers, a and b, are off the reference and apart: nothing backs its clean.
  assert.equal(c.record.outcome, 'inconclusive')
  assert.equal(c.record.crowd?.corroborated, false)
  assert.deepEqual([a.record.outcome, b.record.outcome], ['inflated', 'inflated'])
  assert.equal(sellers.longAsks('c'), 1, 'a crowd asked c again while its own first ask was out')
  // Both crowds hold c's own first ask as its vote.
  const ownAsk = c.record.seller[0]!.requestIds
  for (const record of [a.record, b.record]) {
    assert.deepEqual(record.crowd!.backers.find((backer) => backer.peerId === 'c')?.request.requestIds, ownAsk)
    valid(record, record === a.record ? 'a' : 'b')
  }
})

test('concurrent crowds waiting on a seller\'s vote that fails share one replacement ask: the seller is asked once more, not once per crowd', async () => {
  let firstOut: () => void = () => {}
  const out = new Promise<void>((resolve) => { firstOut = resolve })
  // c's first ask for the crowd is slow and every try of it signs no input tokens; asked again, c counts like the
  // reference. x, a and b bill a prompt of their own, so each of their crowds needs c's vote.
  const sellers = market({
    x: (content) => referenceCount7(content) + 6_501,
    a: (content) => referenceCount7(content) + 7_000,
    b: (content) => referenceCount7(content) + 9_000,
    c: (content, call) => (call <= SIGNED_REQUEST_TRIES ? null : referenceCount7(content)),
  }, {
    limiter: new ConcurrencyLimiter(8),
    onFetch: async (peer, _content, call, signal) => {
      if (peer !== 'c' || call !== 1) return
      firstOut()
      await waitUnlessStopped(150, signal)
    },
  })
  await sellers.ready()
  const records = await Promise.all(['x', 'a', 'b'].map(async (peer) => {
    const checked = await sellers.check(peer)
    return { peer, record: checked.record }
  }))
  await out
  // One crowd sent the first ask (every try of it); the two that waited on it share one replacement.
  assert.equal(sellers.longAsks('c'), SIGNED_REQUEST_TRIES + 1, 'each waiting crowd sent a replacement ask of its own')
  const replacements = records.flatMap(({ record }) => record.crowd?.backers.filter((backer) => backer.peerId === 'c') ?? [])
  assert.ok(replacements.length >= 2, JSON.stringify(records.map(({ record }) => record.crowd?.counts)))
  assert.equal(new Set(replacements.map((backer) => JSON.stringify(backer.request.requestIds))).size, 1, 'the waiting crowds tallied different answers of c')
  for (const { peer, record } of records) valid(record, peer)
})

test('input overhead crowd vote uses the smallest over-line ask regardless of ask order in both run and validator', async () => {
  const shifted = (delta: number) => (content: string): number => referenceCount7(content) + delta
  const run = async (asks: number[]) => {
    const sellers = market({ a: longAsks(...asks.map(shifted)), b: referenceCount7, c: shifted(1_500) })
    return (await sellers.check('a')).record
  }
  // An ask under the line beside one over it, in both orders.
  const underFirst = await run([-1_250, 1_500])
  const overFirst = await run([1_500, -1_250])
  for (const record of [underFirst, overFirst]) {
    assert.equal(record.outcome, 'inconclusive', record.reason ?? '')
    assert.equal(record.crowd!.agree, 1)
    assert.equal(record.crowd!.largestGroup, 2)
    assert.equal(record.crowd!.outvoted, true)
    valid(record, 'a')
  }
  // Each run writes its own long text, so the votes are compared as offsets from that run's reference count.
  const offsets = (record: InputOverheadV1) => record.crowd!.counts.map((count) => (count === null ? null : count - record.reference.count!))
  assert.deepEqual(offsets(underFirst), offsets(overFirst))
  assert.deepEqual(offsets(underFirst), [0, 1_500, 1_500])
  // Two different asks over the line, in both orders: the smaller one is the seller's vote.
  const largerFirst = await run([2_500, 1_500])
  const smallerFirst = await run([1_500, 2_500])
  for (const record of [largerFirst, smallerFirst]) {
    assert.equal(record.outcome, 'inconclusive', record.reason ?? '')
    assert.equal(record.crowd!.outvoted, true)
    valid(record, 'a')
  }
  assert.deepEqual(offsets(largerFirst), offsets(smallerFirst))
  assert.deepEqual(offsets(largerFirst), [0, 1_500, 1_500])
})

test('measureInputOverheadReference cancels queued reference requests when its deadline expires so none are dispatched after capacity frees', async () => {
  const limiter = createReferenceRequestLimiter(
    { referenceMaxConcurrentRequests: 1, referenceMaxConcurrentRequestsPerModel: 1 } as never,
    { newAccountMinimumRequestIntervalMs: 1 },
  )
  let release: () => void = () => {}
  const blocker = new Promise<void>((resolve) => { release = resolve })
  // Other work holds the only slot of the reference's limiter.
  const holding = limiter.run('model', () => blocker)
  let dispatched = 0
  let receivedSignal: AbortSignal | undefined
  const result = await measureInputOverheadReference({
    timeLimitMs: 30,
    ask: async (contents, signal) => {
      receivedSignal = signal
      const results = await Promise.all(contents.map(() => limiter.run('model', async () => {
        dispatched += 1
        return { inputTokens: 1_000, provider: 'maker', failure: null }
      }, signal)))
      return { upstream: { kind: 'test' }, results }
    },
  })
  assert.equal(result.count, null)
  assert.match(result.failure ?? '', /within 30ms/)
  assert.equal(receivedSignal?.aborted, true)
  release()
  await holding
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(dispatched, 0, 'a queued reference request was dispatched after the deadline')
})

test('input overhead stores failure categories and validated HTTP statuses without raw error details, while keeping structured failures intact', async (t) => {
  const assertNoRaw = (record: InputOverheadV1, label: string): void => {
    const json = JSON.stringify(record)
    assert.ok(!json.includes('127.0.0.1'), `${label}: stored record must not contain 127.0.0.1`)
    assert.ok(!json.includes('8377'), `${label}: stored record must not contain 8377`)
    assert.ok(!json.includes('internal.auditor.local'), `${label}: stored record must not contain internal.auditor.local`)
  }
  const unusedResponseAuth: ResponseAuthReader = {
    async waitForVerified({ requestId }) {
      return { requestId, status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'ResponseAuth is not verified' }
    },
    close() {},
  }
  const fixedText = generateInputOverheadText(fixedSequence(1))
  let reqSeq = 0
  const requestIdForAttempt = () => `sanitize-io-${++reqSeq}`
  const healthyReference = () => measureInputOverheadReference({ ask: referenceAsk(), text: fixedText })

  await t.test('reference asks throwing connection and URL fetch errors store clean categories with zero raw details', async () => {
    for (const [label, error] of [
      ['ref-econnrefused', new Error('connect ECONNREFUSED 127.0.0.1:8377')],
      ['ref-fetch-url', new Error('fetch failed: https://internal.auditor.local:8443/v1/messages')],
    ] as const) {
      const logged: Array<{ category: string; httpStatus?: number | null; errorCode?: string | null }> = []
      const record = await runInputOverhead({
        proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
        limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
        reference: () => measureInputOverheadReference({
          ask: async () => { throw error },
          text: fixedText,
          onDebugFailure: (detail) => logged.push(detail),
        }),
      })
      assert.equal(record.outcome, 'inconclusive', label)
      assertNoRaw(record, label)
      assert.equal(record.reference.failure, 'the reference could not be asked: connection failed', label)
      assert.equal(record.reason, 'no reference to compare with: the reference could not be asked: connection failed', label)
      assert.ok(logged.some((detail) => detail.category === 'the reference could not be asked: connection failed'), `${label}: debug callback receives structured category`)
      assert.ok(!JSON.stringify(logged).includes('127.0.0.1') && !JSON.stringify(logged).includes('internal.auditor.local'), `${label}: debug callback never leaks raw host/URL`)
      valid(record, 'a')
    }

    // Per-ask reference HTTP error body also stores only the validated HTTP status, even when body text says timeout.
    const refHttpLogged: Array<{ category: string; httpStatus?: number | null }> = []
    const refHttp = await measureInputOverheadReference({
      text: fixedText,
      ask: async (contents) => ({
        upstream: null,
        results: contents.map(() => ({
          inputTokens: null,
          failure: 'reference endpoint 504: Gateway Timeout at https://internal.auditor.local:8443/v1/messages',
        })),
      }),
      onDebugFailure: (detail) => refHttpLogged.push(detail),
    })
    assert.equal(refHttp.failure, 'the reference answered HTTP 504')
    assert.ok(!JSON.stringify(refHttp).includes('internal.auditor.local'))
    assert.ok(refHttpLogged.some((detail) => detail.httpStatus === 504 && detail.category === 'the reference answered HTTP 504'))
    assert.ok(!JSON.stringify(refHttpLogged).includes('internal.auditor.local'))

    // Multi-provider reference failure uses one fixed category with zero interpolated provider labels; unsafe labels become opaque provider-N.
    const multiProviderRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: () => measureInputOverheadReference({
        text: fixedText,
        ask: async () => ({
          upstream: null,
          results: [
            { inputTokens: 5_000, provider: 'Provider (US) & Co', failure: null },
            { inputTokens: 5_000, provider: 'Provider:EU', failure: null },
          ],
        }),
      }),
    })
    assert.equal(multiProviderRecord.reference.failure, 'the reference answered from more than one provider')
    assert.deepEqual(multiProviderRecord.reference.asks.map((ask) => ask.provider), ['provider-1', 'provider-2'])
    valid(multiProviderRecord, 'a')
  })

  await t.test('seller ask failing with ECONNREFUSED stores connection failed and keeps signedRequestFailure may-pass', async () => {
    const logged: Array<{ category: string; errorCode?: string | null }> = []
    const connRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: healthyReference,
      fetchFn: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8377') },
      onDebugFailure: (detail) => logged.push(detail),
    })
    assert.equal(connRecord.outcome, 'inconclusive')
    assert.equal(connRecord.seller.length, 1)
    assertNoRaw(connRecord, 'seller-econnrefused')
    assert.equal(connRecord.seller[0]!.failureReason, 'connection failed')
    assert.equal(connRecord.reason, 'the seller\'s signed input tokens could not be read: connection failed')
    assert.equal(signedRequestFailure(connRecord.seller[0]!), 'may-pass')
    assert.ok(logged.some((detail) => detail.category === 'connection failed'), 'debug callback receives structured category')
    assert.ok(!JSON.stringify(logged).includes('127.0.0.1:8377'), 'debug callback never leaks raw host/port')
    valid(connRecord, 'a')
  })

  await t.test('seller ask returning HTTP 503 with an upstream URL body stores only the validated HTTP status', async () => {
    const logged: Array<{ category: string; httpStatus?: number | null }> = []
    const http503Record = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: healthyReference,
      fetchFn: async () => new Response('upstream https://internal.auditor.local:8443/v1/chat failed', {
        status: 503, headers: { 'retry-after': '0' },
      }),
      onDebugFailure: (detail) => logged.push(detail),
    })
    assert.equal(http503Record.outcome, 'inconclusive')
    assert.equal(http503Record.seller.length, 1)
    assert.equal(http503Record.seller[0]!.statusCode, 503)
    assertNoRaw(http503Record, 'seller-http-503')
    assert.equal(http503Record.seller[0]!.failureReason, 'the seller answered HTTP 503')
    assert.equal(http503Record.reason, 'the seller\'s signed input tokens could not be read: the seller answered HTTP 503')
    assert.equal(signedRequestFailure(http503Record.seller[0]!), 'may-pass')
    assert.ok(logged.some((detail) => detail.httpStatus === 503 && detail.category === 'the seller answered HTTP 503'), 'debug callback receives structured status')
    assert.ok(!JSON.stringify(logged).includes('internal.auditor.local:8443'), 'debug callback never leaks raw HTTP body')
    valid(http503Record, 'a')

    // Attempt 1 HTTP 503 followed by attempt 2 ECONNREFUSED keeps the connection-failed category with no raw details.
    let attempt = 0
    const mixedRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: healthyReference,
      fetchFn: async () => {
        attempt += 1
        if (attempt === 1) {
          return new Response('upstream https://internal.auditor.local:8443/v1/chat failed', { status: 503, headers: { 'retry-after': '0' } })
        }
        throw new Error('connect ECONNREFUSED 127.0.0.1:8377')
      },
    })
    assertNoRaw(mixedRecord, 'seller-503-then-econnrefused')
    assert.equal(mixedRecord.seller[0]!.failureReason, 'connection failed')
    // Sanitization is idempotent even with a retained non-200 statusCode from an earlier try.
    const secondPassLogs: unknown[] = []
    sanitizeSellerRequest(mixedRecord.seller[0]!, { onDebugFailure: (detail) => secondPassLogs.push(detail) })
    assert.equal(mixedRecord.seller[0]!.failureReason, 'connection failed')
    assert.deepEqual(secondPassLogs, [])
    valid(mixedRecord, 'a')

    // Timeout (including bounded probe idle timeout), unrecognized errors, and raw responseAuth failures map cleanly.
    const timeoutRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: healthyReference,
      fetchFn: async () => { throw new DOMException('The operation was aborted due to timeout at 127.0.0.1:8377', 'TimeoutError') },
    })
    assertNoRaw(timeoutRecord, 'seller-timeout')
    assert.equal(timeoutRecord.seller[0]!.failureReason, 'the request timed out')

    const probeTimeoutRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: healthyReference,
      fetchFn: async () => { throw new Error('the seller did not answer the long text within 60000ms') },
    })
    assert.equal(probeTimeoutRecord.seller[0]!.failureReason, 'the request timed out')

    const unknownRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: healthyReference,
      fetchFn: async () => { throw new Error('unexpected internal state at 127.0.0.1:8377') },
    })
    assertNoRaw(unknownRecord, 'seller-unknown')
    assert.equal(unknownRecord.seller[0]!.failureReason, 'request failed')

    const rawAuthRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE,
      responseAuthReader: {
        async waitForVerified(query) {
          return {
            requestId: query.requestId, status: 'invalid',
            responseAuth: { ...signedRecord(query), verified: false, verificationError: 'sqlite error at 127.0.0.1:8377' },
            signedPreimages: null, failureReason: 'verify failed at 127.0.0.1:8377',
          }
        },
        close() {},
      },
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: healthyReference,
      fetchFn: async (_url, init) => Response.json({}, { headers: { 'x-antseed-request-id': new Headers(init?.headers).get('x-antseed-request-id')! } }),
    })
    assertNoRaw(rawAuthRecord, 'seller-raw-response-auth')
    assert.equal(rawAuthRecord.seller[0]!.responseAuth?.failureReason, 'ResponseAuth is not verified')
    assert.equal(rawAuthRecord.seller[0]!.responseAuth?.record?.verificationError, 'ResponseAuth is not verified')
    assert.equal(rawAuthRecord.seller[0]!.failureReason, 'ResponseAuth is not verified')
    const authSecondPassLogs: unknown[] = []
    sanitizeSellerRequest(rawAuthRecord.seller[0]!, { onDebugFailure: (detail) => authSecondPassLogs.push(detail) })
    assert.equal(rawAuthRecord.seller[0]!.responseAuth?.record?.verificationError, 'ResponseAuth is not verified')
    assert.deepEqual(authSecondPassLogs, [])
  })

  await t.test('crowd throwing a raw connection error stores only the category in record.reason', async () => {
    let refCount = 0
    let capturedBody: Uint8Array | undefined
    const crowdErrRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE,
      responseAuthReader: {
        async waitForVerified(query) {
          return {
            requestId: query.requestId, status: 'verified', responseAuth: signedRecord(query), failureReason: null,
            signedPreimages: {
              encoding: 'antseed-http-codec-v1', signatureEncoding: 'antseed-response-auth-signing-v1',
              requestBase64: signedRequestBase64(query.requestId, capturedBody),
              responseBase64: Buffer.from(encodeHttpResponse({
                requestId: query.requestId, statusCode: 200, headers: {},
                body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: refCount } })),
              })).toString('base64'),
              responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}`,
            },
          }
        },
        close() {},
      },
      limiter: new ConcurrencyLimiter(4), requestIdForAttempt,
      reference: async () => {
        const ref = await healthyReference()
        refCount = ref.count!
        return ref
      },
      fetchFn: async (_url, init) => {
        capturedBody = init!.body as Uint8Array
        const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
        return Response.json({}, { headers: { 'x-antseed-request-id': requestId } })
      },
      requireCrowdForClean: true,
      crowd: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8377') },
    })
    assert.equal(crowdErrRecord.outcome, 'inconclusive')
    assertNoRaw(crowdErrRecord, 'crowd-econnrefused')
    assert.equal(crowdErrRecord.reason, 'connection failed')
    valid(crowdErrRecord, 'a')
  })

  await t.test('normal structured verifier failures stay intact (no input tokens, audit stopped)', async () => {
    const noTokensMarket = market({ a: () => null, b: referenceCount7 })
    const noTokens = (await noTokensMarket.check('a')).record
    assert.equal(noTokens.outcome, 'inconclusive')
    assert.equal(noTokens.seller[0]!.failureReason, 'the response the seller signed reports no input tokens')
    assert.equal(noTokens.reason, 'the seller\'s signed input tokens could not be read: the response the seller signed reports no input tokens')
    valid(noTokens, 'a')

    const stopped = new AbortController()
    stopped.abort()
    const stoppedRecord = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: 'a', service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), reference: healthyReference, signal: stopped.signal,
    })
    assert.equal(stoppedRecord.outcome, 'inconclusive')
    assert.equal(stoppedRecord.seller[0]!.failureReason, 'the audit was stopped')
    assert.equal(signedRequestFailure(stoppedRecord.seller[0]!), 'stopped')
    valid(stoppedRecord, 'a')
  })
})

test('an early unread crowd reply that could overturn input-overhead leaves live and replay inconclusive while preserving paid requests', async () => {
  // 3 sellers: audited seller `a` inflates, `b` backs the reference, `c` returns an early unreadable reply (null).
  // `c` could agree with `a` (2 vs 1 -> outvoted), so neither live nor replay may decide inflated.
  const sellers = market({
    a: (content) => referenceCount7(content) + 6_501,
    b: referenceCount7,
    c: () => null,
  })
  const { record } = await sellers.check('a')
  assert.equal(record.outcome, 'inconclusive', JSON.stringify(record.crowd))
  assert.ok(record.crowd, 'crowd must be stored with the unread vote')
  assert.equal(record.crowd.counts.length, 3)
  assert.ok(record.crowd.counts.includes(null), JSON.stringify(record.crowd.counts))
  assert.equal(inputOverheadPaidRequests(record).length, 4, 'paid accounting preserves seller + crowd asks')
  valid(record, 'a')

  // Replay rejects a tampered record claiming inflated with the same unread vote in the crowd.
  const tampered = { ...structuredClone(record), outcome: 'inflated' as const, reason: null }
  assert.throws(() => validateInputOverhead(tampered, { auditedPeerId: 'a', auditedService: SERVICE }), /does not follow from its asks \(inconclusive\)/)
})

test('input-overhead default warnings emit only allowlisted failure categories without raw upstream error text', async () => {
  const customToken = 'tok_custom_9f8e7d6c5b4a3210_VALUE'
  const privateUrl = 'https://private.internal.example:8443/v1/chat'
  const warnings: string[] = []
  const unusedResponseAuth: ResponseAuthReader = {
    async waitForVerified({ requestId }) {
      return { requestId, status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'ResponseAuth is not verified' }
    },
    close() {},
  }
  const forEnv = INPUT_OVERHEAD_CHECK.forRun({ runId: 'warn-test' } as never) as (env: unknown) => ReturnType<typeof createInputOverheadScreen<unknown>>
  const makeScreen = (refFails: boolean) => forEnv({
    model: SERVICE,
    sellers: [{ peerId: 'a', service: SERVICE }],
    seller: {
      proxyBaseUrl: 'http://127.0.0.1:8390',
      responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4),
      fetchFn: async () => new Response(`upstream rejected key=${customToken} at ${privateUrl}`, { status: 400 }),
    },
    reference: {
      inputTokens: async (_bank: unknown, contents: readonly string[]) => ({
        upstream: null,
        results: contents.map((content) => (refFails
          ? { inputTokens: null, provider: null, failure: `reference error 503 key=${customToken} at ${privateUrl}` }
          : { inputTokens: referenceCount7(content), provider: 'ref', failure: null })),
      }),
    },
    limiters: { reference: new ConcurrencyLimiter(4) },
    report: {
      warn: (message: string) => warnings.push(message),
      reference: () => {},
    },
  })

  // Case 1: reference failure with raw upstream text.
  const refScreen = makeScreen(true)
  await refScreen.ready(null as never)
  // Case 2: seller failure with raw upstream HTTP 400 body.
  const sellerScreen = makeScreen(false)
  await sellerScreen.check({ peerId: 'a', service: SERVICE }, null as never)

  assert.ok(warnings.length > 0, 'expected default warnings to be emitted')
  for (const line of warnings) {
    assert.ok(!line.includes(customToken), `default warning emitted raw upstream value: ${line}`)
    assert.ok(!line.includes(privateUrl), `default warning emitted upstream URL: ${line}`)
  }
})

test('input-overhead debug logs emit only structured allowlisted failure fields when ANTSEED_DEBUG is enabled', async () => {
  const customToken = 'tok_debug_9f8e7d6c5b4a3210_VALUE'
  const privateUrl = 'https://private.internal.example:8443/v1/chat'
  const warnings: string[] = []
  const debugLines: string[] = []
  const prevDebug = process.env['ANTSEED_DEBUG']
  const prevContentFree = process.env['ANTSEED_CONTENT_FREE_LOGS']
  const originalWarn = console.warn
  process.env['ANTSEED_DEBUG'] = '1'
  delete process.env['ANTSEED_CONTENT_FREE_LOGS']
  console.warn = (...args: unknown[]) => { debugLines.push(args.map(String).join(' ')) }
  try {
    const unusedResponseAuth: ResponseAuthReader = {
      async waitForVerified({ requestId }) {
        return { requestId, status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'ResponseAuth is not verified' }
      },
      close() {},
    }
    const forEnv = INPUT_OVERHEAD_CHECK.forRun({ runId: 'debug-warn-test' } as never) as (env: unknown) => ReturnType<typeof createInputOverheadScreen<unknown>>
    const makeScreen = (mode: 'ref-body' | 'ref-throw' | 'seller-body') => forEnv({
      model: SERVICE,
      sellers: [{ peerId: 'a', service: SERVICE }],
      seller: {
        proxyBaseUrl: 'http://127.0.0.1:8390',
        responseAuthReader: unusedResponseAuth,
        limiter: new ConcurrencyLimiter(4),
        fetchFn: async () => new Response(`upstream rejected key=${customToken} at ${privateUrl}`, { status: 400 }),
      },
      reference: {
        inputTokens: async (_bank: unknown, contents: readonly string[]) => {
          if (mode === 'ref-throw') {
            const err = Object.assign(new Error(`upstream fetch failed key=${customToken} at ${privateUrl}`), { code: 'ECONNREFUSED' })
            throw err
          }
          return {
            upstream: null,
            results: contents.map((content) => (mode === 'ref-body'
              ? { inputTokens: null, provider: null, failure: `reference error 503 key=${customToken} at ${privateUrl}` }
              : { inputTokens: referenceCount7(content), provider: 'ref', failure: null })),
          }
        },
      },
      limiters: { reference: new ConcurrencyLimiter(4) },
      report: {
        warn: (message: string) => warnings.push(message),
        reference: () => {},
      },
    })

    await makeScreen('ref-body').ready(null as never)
    await makeScreen('ref-throw').ready(null as never)
    await makeScreen('seller-body').check({ peerId: 'a', service: SERVICE }, null as never)
    // Unsafe callId passed directly to `debugFailureDetail` is also dropped rather than echoed.
    debugFailureDetail(`${SERVICE}: input overhead`, {
      callId: `bad:${privateUrl}?key=${customToken}`,
      category: 'request failed',
    })

    assert.ok(warnings.length > 0, 'expected default warnings to be emitted')
    assert.ok(debugLines.length > 0, 'expected debug log lines to be emitted under ANTSEED_DEBUG=1')
    for (const line of [...warnings, ...debugLines]) {
      assert.ok(!line.includes(customToken), `log emitted raw upstream value: ${line}`)
      assert.ok(!line.includes(privateUrl), `log emitted upstream URL: ${line}`)
    }
  } finally {
    console.warn = originalWarn
    if (prevDebug === undefined) delete process.env['ANTSEED_DEBUG']
    else process.env['ANTSEED_DEBUG'] = prevDebug
    if (prevContentFree === undefined) delete process.env['ANTSEED_CONTENT_FREE_LOGS']
    else process.env['ANTSEED_CONTENT_FREE_LOGS'] = prevContentFree
  }
})

test('input-overhead stores opaque provider labels and never copies upstream provider text into warnings, debug logs, or evidence while preserving replay', async () => {
  const customToken = 'tok_provider_9f8e7d6c5b4a3210_VALUE'
  const urlProvider = `https://upstream.internal.example:8443/v1?token=${customToken}`
  const schemelessProvider = 'internal.corp.example/v1/models'
  const keyShapedProvider = 'sk-ant-api03-AbCdEfGh1234567890'
  const warnings: string[] = []
  const debugLines: string[] = []
  const prevDebug = process.env['ANTSEED_DEBUG']
  const prevContentFree = process.env['ANTSEED_CONTENT_FREE_LOGS']
  const originalWarn = console.warn
  process.env['ANTSEED_DEBUG'] = '1'
  delete process.env['ANTSEED_CONTENT_FREE_LOGS']
  console.warn = (...args: unknown[]) => { debugLines.push(args.map(String).join(' ')) }
  try {
    const unusedResponseAuth: ResponseAuthReader = {
      async waitForVerified({ requestId }) {
        return { requestId, status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'ResponseAuth is not verified' }
      },
      close() {},
    }
    const forEnv = INPUT_OVERHEAD_CHECK.forRun({ runId: 'provider-safety-io' } as never) as (env: unknown) => ReturnType<typeof createInputOverheadScreen<unknown>>
    const multiScreen = forEnv({
      model: SERVICE,
      sellers: [{ peerId: 'a', service: SERVICE }],
      seller: { proxyBaseUrl: 'http://127.0.0.1:8390', responseAuthReader: unusedResponseAuth, limiter: new ConcurrencyLimiter(4) },
      reference: {
        inputTokens: async () => ({
          upstream: null,
          results: [
            { inputTokens: 5_000, provider: urlProvider, failure: null },
            { inputTokens: 5_000, provider: schemelessProvider, failure: null },
          ],
        }),
      },
      limiters: { reference: new ConcurrencyLimiter(4) },
      report: { warn: (message: string) => warnings.push(message), reference: () => {} },
    })
    const multiRef = await multiScreen.ready(null as never)
    const multiRecord = await multiScreen.check({ peerId: 'a', service: SERVICE }, null as never)
    assert.equal(multiRef.count, null)
    assert.equal(multiRecord.outcome, 'inconclusive')
    assert.equal(multiRecord.reference.failure, 'the reference answered from more than one provider')
    assert.deepEqual(multiRecord.reference.asks.map((ask) => ask.provider), ['provider-1', 'provider-2'])
    const serializedMulti = JSON.stringify(multiRecord)
    for (const text of [serializedMulti, ...warnings, ...debugLines]) {
      assert.ok(!text.includes(customToken), `emitted raw provider value: ${text}`)
      assert.ok(!text.includes('upstream.internal.example'), `emitted raw provider URL: ${text}`)
      assert.ok(!text.includes(schemelessProvider), `emitted schemeless provider host/path: ${text}`)
    }
    valid(JSON.parse(serializedMulti) as InputOverheadV1, 'a')

    // Equal provider labels (URL, schemeless host/path, or key-shaped) map to identical opaque labels in live measurement AND replay.
    for (const rawProvider of [urlProvider, schemelessProvider, keyShapedProvider]) {
      const sameRef = await measureInputOverheadReference({
        text: generateInputOverheadText(fixedSequence(1)),
        ask: async () => ({
          upstream: null,
          results: [
            { inputTokens: 5_000, provider: rawProvider, failure: null },
            { inputTokens: 5_000, provider: rawProvider, failure: null },
          ],
        }),
      })
      assert.equal(sameRef.count, 5_000)
      assert.deepEqual(sameRef.asks.map((ask) => ask.provider), ['provider-1', 'provider-1'])
      assert.ok(!JSON.stringify(sameRef).includes(rawProvider))
      assert.equal(referenceCount(sameRef.asks).count, 5_000)
    }
  } finally {
    console.warn = originalWarn
    if (prevDebug === undefined) delete process.env['ANTSEED_DEBUG']
    else process.env['ANTSEED_DEBUG'] = prevDebug
    if (prevContentFree === undefined) delete process.env['ANTSEED_CONTENT_FREE_LOGS']
    else process.env['ANTSEED_CONTENT_FREE_LOGS'] = prevContentFree
  }
})

test('input-overhead live witness admission matches replay: a witness offering only a configured alias is not asked live and the record replays valid in submit and confirmation', async () => {
  const canonical = 'claude-sonnet-5'
  const configuredAlias = 'operator-custom-alias-99'
  const peerA = 'aa'.repeat(20)
  const peerAlias = 'bb'.repeat(20)
  const peerCanonical = 'cc'.repeat(20)
  const askedPeers: string[] = []
  const bodies = new Map<string, Uint8Array>()
  const counts = new Map<string, number>()
  const services = new Map<string, string>([
    [peerA, canonical],
    [peerAlias, configuredAlias],
    [peerCanonical, canonical],
  ])
  const fetchFn: typeof fetch = async (_url, init) => {
    const headers = new Headers(init?.headers)
    const requestId = headers.get('x-antseed-request-id')!
    const peer = headers.get('x-antseed-pin-peer')!
    askedPeers.push(peer)
    const body = init!.body as Uint8Array
    bodies.set(requestId, body)
    const content = (JSON.parse(new TextDecoder().decode(body)) as { messages: Array<{ content: string }> }).messages[0]!.content
    counts.set(requestId, peer === peerA ? referenceCount7(content) + 6_501 : referenceCount7(content))
    return Response.json({}, {
      headers: {
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': '100',
        'x-antseed-output-tokens': '10',
        'x-antseed-total-tokens': '110',
        'x-antseed-input-usd-per-million': '1',
        'x-antseed-output-usd-per-million': '2',
        'x-antseed-estimated-cost-usd': '0.00012',
      },
    })
  }
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified(input) {
      const peer = input.sellerPeerId
      const advertisedService = services.get(peer) ?? input.advertisedService
      return {
        requestId: input.requestId,
        status: 'verified',
        responseAuth: signedRecord({ ...input, advertisedService }),
        signedPreimages: {
          encoding: 'antseed-http-codec-v1',
          signatureEncoding: 'antseed-response-auth-signing-v1',
          requestBase64: signedRequestBase64(input.requestId, bodies.get(input.requestId)),
          responseBase64: Buffer.from(encodeHttpResponse({
            requestId: input.requestId, statusCode: 200, headers: {},
            body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: counts.get(input.requestId)! } })),
          })).toString('base64'),
          responseAuthSigningBase64: 'AA==',
          requestHash: `0x${'44'.repeat(32)}`,
          responseHash: `0x${'55'.repeat(32)}`,
        },
        failureReason: null,
      }
    },
    close() {},
  }
  const forEnv = INPUT_OVERHEAD_CHECK.forRun({ runId: 'alias-replay-io' } as never) as (env: unknown) => ReturnType<typeof createInputOverheadScreen<unknown>>
  const screen = forEnv({
    model: canonical,
    sellers: [
      { peerId: peerA, service: canonical },
      { peerId: peerAlias, service: configuredAlias },
      { peerId: peerCanonical, service: canonical },
    ],
    seller: { proxyBaseUrl: 'http://127.0.0.1:8390', responseAuthReader, limiter: new ConcurrencyLimiter(4), fetchFn },
    reference: {
      inputTokens: async (_bank: unknown, contents: readonly string[]) => ({
        upstream: null,
        results: contents.map((content) => ({ inputTokens: referenceCount7(content), provider: 'Provider-A', failure: null })),
      }),
    },
    limiters: { reference: new ConcurrencyLimiter(4) },
    report: { warn: () => {}, reference: () => {} },
  })
  const record = await screen.check({ peerId: peerA, service: canonical, serviceAliases: [canonical, configuredAlias] }, null as never)
  assert.ok(!askedPeers.includes(peerAlias), `witness offering only operator-configured alias must not be asked live: ${JSON.stringify(askedPeers)}`)
  assert.ok(askedPeers.includes(peerCanonical), 'canonical witness must still be asked')
  assert.equal(record.outcome, 'inflated', record.reason ?? '')
  const evidence = {
    target: { peerId: peerA, service: canonical },
    reference: { referenceModel: canonical },
    inputOverhead: JSON.parse(JSON.stringify(record)) as InputOverheadV1,
  }
  assert.doesNotThrow(() => validateStoredChecks(evidence, 'submit'))
  assert.doesNotThrow(() => validateStoredChecks(evidence, 'confirmer'))
})

test('input-overhead keeps decisive signed witness votes at the crowd deadline while leaving inconclusive tallies inconclusive in both live and replay', async () => {
  const wait = (ms: number, signal?: AbortSignal) => waitUnlessStopped(ms, signal)
  // 2 backers + 1 pending at the crowd deadline: pending vote can at most tie (1 + 1 <= 2), so flag holds live and on replay.
  const decisive = market({
    a: (content) => referenceCount7(content) + 6_501,
    b: referenceCount7,
    c: referenceCount7,
    d: referenceCount7,
  }, {
    crowdTimeLimitMs: 80,
    onFetch: async (peer, _content, _call, signal) => {
      if (peer === 'd') await wait(500, signal)
    },
  })
  const { record: decisiveRecord } = await decisive.check('a')
  assert.equal(decisiveRecord.outcome, 'inflated', `expected decisive flag at deadline: ${decisiveRecord.reason}`)
  assert.ok(decisiveRecord.crowd, 'crowd must be stored with completed votes and null for pending witness')
  assert.equal(decisiveRecord.crowd.counts.length, 4)
  assert.equal(decisiveRecord.crowd.counts.filter((v) => v === null).length, 1)
  assert.equal(decisiveRecord.crowd.backers.length, 2)
  assert.ok(inputOverheadPaidRequests(decisiveRecord).length >= 4, 'paid accounting preserves dispatched asks')
  valid(JSON.parse(JSON.stringify(decisiveRecord)) as InputOverheadV1, 'a')

  // 1 backer + 2 pending at the crowd deadline: 2 pending could outvote 1 backer -> inconclusive in both live and replay.
  const inconclusive = market({
    a: (content) => referenceCount7(content) + 6_501,
    b: referenceCount7,
    c: referenceCount7,
    d: referenceCount7,
  }, {
    crowdTimeLimitMs: 80,
    onFetch: async (peer, _content, _call, signal) => {
      if (peer === 'c' || peer === 'd') await wait(500, signal)
    },
  })
  const { record: incRecord } = await inconclusive.check('a')
  assert.equal(incRecord.outcome, 'inconclusive', JSON.stringify(incRecord.crowd))
  assert.ok(incRecord.crowd, 'crowd must be stored with null entries for pending witnesses')
  assert.equal(incRecord.crowd.counts.filter((v) => v === null).length, 2)
  assert.equal(incRecord.crowd.backers.length, 1)
  valid(JSON.parse(JSON.stringify(incRecord)) as InputOverheadV1, 'a')
  const tampered = { ...JSON.parse(JSON.stringify(incRecord)) as InputOverheadV1, outcome: 'inflated' as const, reason: null }
  assert.throws(() => validateInputOverhead(tampered, { auditedPeerId: 'a', auditedService: SERVICE }), /does not follow/)
})

test('input-overhead omits upstream reference cache key maps from serialized evidence while keeping cachedInput and identical replay', async () => {
  const customCacheKey = 'usage.tenant_alpha_acct_42.cache_read_input_tokens'
  const extraCacheKey = 'cache_deployment_9912'
  const text = generateInputOverheadText(fixedSequence(1))
  const cache1: Record<string, number> = { [customCacheKey]: 1_200, [extraCacheKey]: 400 }
  const cache2: Record<string, number> = { [customCacheKey]: 1_200 }
  const ref = await measureInputOverheadReference({
    text,
    ask: async () => ({
      upstream: null,
      results: [
        { inputTokens: 5_000, cachedInput: true, cache: cache1, provider: 'Provider-A', failure: null },
        { inputTokens: 5_000, cachedInput: true, cache: cache2, provider: 'Provider-A', failure: null },
      ],
    }),
  })
  assert.equal(ref.count, 5_000)
  assert.deepEqual(ref.asks.map((ask) => ask.cachedInput), [true, true])
  const serializedRef = JSON.stringify(ref)
  assert.ok(!serializedRef.includes(customCacheKey), `serialized reference must omit upstream cache key path: ${serializedRef}`)
  assert.ok(!serializedRef.includes(extraCacheKey), `serialized reference must omit upstream cache key: ${serializedRef}`)
  assert.ok(!serializedRef.includes('"cache"'), `serialized reference must omit cache map: ${serializedRef}`)

  const sellerStub = seller({ usage: () => 5_000, peerId: 'a' })
  const record = await runInputOverhead({
    proxyBaseUrl: 'http://127.0.0.1:8390',
    peerId: 'a',
    service: SERVICE,
    responseAuthReader: sellerStub.responseAuthReader,
    limiter: new ConcurrencyLimiter(2),
    fetchFn: sellerStub.fetchFn,
    reference: async () => ref,
  })
  assert.equal(record.outcome, 'clean')
  const serializedRecord = JSON.stringify(record)
  assert.ok(!serializedRecord.includes(customCacheKey))
  assert.ok(!serializedRecord.includes('"cache"'))
  assert.doesNotThrow(() => valid(JSON.parse(serializedRecord) as InputOverheadV1, 'a'))
  // Stored evidence that attempts to smuggle an upstream cache key map on a reference ask is rejected by validateInputOverhead.
  const tampered = JSON.parse(serializedRecord) as InputOverheadV1
  ;(tampered.reference.asks[0] as unknown as Record<string, unknown>)['cache'] = { [customCacheKey]: 1_200 }
  assert.throws(() => valid(tampered, 'a'), /reference asks are not well formed/)
})

test('input-overhead stores only replay-required fields, omits raw reference upstream metadata from packaged evidence bytes, and validateInputOverhead rejects upstream', async () => {
  const privateUpstream = {
    name: 'private-io-router',
    type: 'openai',
    baseUrl: 'https://private-io-8822.internal/v1',
    model: 'internal-io-model-8822',
    protocol: 'openai-chat-completions',
    request: { overrides: { x_internal_route: 'secret-route-55' }, omissions: ['top_p'] },
    providerPin: ['PrivatePin-8'],
  }
  const text = generateInputOverheadText(fixedSequence(1))
  const ref = await measureInputOverheadReference({
    text,
    ask: async () => ({
      upstream: privateUpstream,
      results: [
        { inputTokens: 5_000, cachedInput: false, provider: 'Provider-A', failure: null },
        { inputTokens: 5_000, cachedInput: false, provider: 'Provider-A', failure: null },
      ],
    }),
  })
  assert.equal('upstream' in (ref as unknown as Record<string, unknown>), false, 'stored input-overhead reference must omit raw upstream')
  const sellerStub = seller({ usage: () => 5_000, peerId: 'a' })
  const record = await runInputOverhead({
    proxyBaseUrl: 'http://127.0.0.1:8390',
    peerId: 'a',
    service: SERVICE,
    responseAuthReader: sellerStub.responseAuthReader,
    limiter: new ConcurrencyLimiter(2),
    fetchFn: sellerStub.fetchFn,
    reference: async () => ref,
  })
  assert.equal(record.outcome, 'clean')

  const dir = await mkdtemp(join(tmpdir(), 'io-p1-4-'))
  try {
    const summaryPath = join(dir, 'consensus.json')
    const sellerPath = join(dir, 'seller-evidence.json')
    await writeFile(summaryPath, JSON.stringify({ ok: true }))
    await writeFile(sellerPath, JSON.stringify({ target: { peerId: 'a', service: SERVICE }, inputOverhead: record }))
    const pub = await prepareAuditPublication({
      evidenceDir: dir,
      runId: 'run-io-p1-4',
      model: SERVICE,
      evidenceHash: `0x${'22'.repeat(32)}`,
      evidencePath: summaryPath,
      evidenceBytes: Buffer.from(JSON.stringify({ ok: true }), 'utf8'),
      referencePaths: [],
      auditEvidencePaths: [sellerPath],
    })
    const packagedSeller = pub.files.find((f) => f.path.endsWith('seller-evidence.json'))!
    const packagedText = Buffer.from(packagedSeller.bytes).toString('utf8')
    for (const marker of ['private-io-8822.internal', 'secret-route-55', 'private-io-router', 'PrivatePin-8', '"upstream"']) {
      assert.ok(!packagedText.includes(marker), `packaged input-overhead evidence must omit ${marker}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  valid(JSON.parse(JSON.stringify(record)) as InputOverheadV1, 'a')
  const withUpstream = JSON.parse(JSON.stringify(record)) as InputOverheadV1
  ;(withUpstream.reference as unknown as Record<string, unknown>)['upstream'] = privateUpstream
  assert.throws(() => valid(withUpstream, 'a'), /upstream/)
})

test('input-overhead preserves probe timeout reason when boundedProbeClock expires on first fetch while parent audit remains active', async () => {
  const parent = totalClock()
  const probeClock = boundedProbeClock({ ...parent, idleMs: 35 })
  const text = generateInputOverheadText(fixedSequence(1))
  let tries = 0
  try {
    const record = await runInputOverhead({
      proxyBaseUrl: 'http://127.0.0.1:8390',
      peerId: 'a',
      service: SERVICE,
      clock: probeClock,
      responseAuthReader: { async waitForVerified() { throw new Error('unused') }, close() {} },
      limiter: new ConcurrencyLimiter(2),
      fetchFn: async (_url, init) => {
        tries += 1
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
        })
      },
      reference: async () => ({
        text,
        asks: [{ inputTokens: 5_000, cachedInput: false, provider: 'provider-1' }, { inputTokens: 5_000, cachedInput: false, provider: 'provider-1' }],
        count: 5_000,
        failure: null,
      } as InputOverheadReferenceV1),
    })
    assert.equal(tries, 1, 'expired bounded probe clock must not start a second try')
    assert.equal(parent.signal.aborted, false, 'parent audit signal must remain active')
    assert.equal(record.outcome, 'inconclusive')
    assert.equal(record.seller[0]?.failureReason, 'the request timed out')
    assert.match(record.reason ?? '', /the request timed out/)
    assert.doesNotMatch(record.reason ?? '', /the audit was stopped/)
  } finally {
    probeClock.close()
    parent.dispose()
  }
})

test('input-overhead screen scopes reference measurements, generated long texts, and witness votes to each audit bank', async () => {
  const bankOld = { referenceId: 'io-bank-old', providerPin: 'old' }
  const bankFresh = { referenceId: 'io-bank-fresh', providerPin: 'fresh' }
  const textOld = generateInputOverheadText(fixedSequence(2))
  const textFresh = generateInputOverheadText(fixedSequence(3))
  const peerA = 'aa'.repeat(20)
  const peerB = 'bb'.repeat(20)
  const signedById = new Map<string, { peerId: string; service: string; requestBase64: string; responseBase64: string }>()
  const fetchFn: typeof fetch = async (_url, init) => {
    const headers = new Headers(init?.headers)
    const peerId = headers.get('x-antseed-pin-peer')!
    const requestId = headers.get('x-antseed-request-id')!
    const rawBody = new TextDecoder().decode(init!.body as Uint8Array)
    const body = JSON.parse(rawBody) as { model: string; messages: Array<{ content: string }> }
    const content = body.messages[0]!.content
    const base = referenceCount7(content)
    const tokens = peerId === peerA ? base + 6_501 : base
    const responseBody = JSON.stringify({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: tokens, completion_tokens: 1 } })
    signedById.set(requestId, {
      peerId,
      service: body.model,
      requestBase64: signedRequestBase64(requestId, init!.body as Uint8Array),
      responseBase64: Buffer.from(encodeHttpResponse({ requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(responseBody) })).toString('base64'),
    })
    return new Response(responseBody, { status: 200, headers: { 'content-type': 'application/json', 'x-antseed-request-id': requestId } })
  }
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified({ requestId }) {
      const ex = signedById.get(requestId)!
      return {
        requestId, status: 'verified',
        responseAuth: { version: 1 as const, requestId, sellerPeerId: ex.peerId, buyerPeerId: 'ff'.repeat(20), advertisedService: ex.service, channelId: `0x${'cc'.repeat(32)}`, provider: 'mock', statusCode: 200, requestHash: `0x${'11'.repeat(32)}`, responseHash: `0x${'22'.repeat(32)}`, responseStartedAt: 1, responseCompletedAt: 2, signature: `0x${'33'.repeat(65)}`, receivedAt: 3, verified: true, verificationError: null },
        signedPreimages: { encoding: 'antseed-http-codec-v1', signatureEncoding: 'antseed-response-auth-signing-v1', requestBase64: ex.requestBase64, responseBase64: ex.responseBase64, responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}` },
        failureReason: null,
      }
    },
    close() {},
  }
  // Unavailable old bank reaches screen first; fresh bank must still run cleanly.
  const screen1 = createInputOverheadScreen<typeof bankOld>({
    model: SERVICE,
    sellers: [{ peerId: peerA, service: SERVICE }, { peerId: peerB, service: SERVICE }],
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn,
    reference: async (bank) => measureInputOverheadReference({
      text: bank.referenceId === bankOld.referenceId ? textOld : textFresh,
      ask: async (contents) => ({
        upstream: null,
        results: contents.map((c) => bank.referenceId === bankOld.referenceId
          ? { inputTokens: null, cachedInput: false, provider: null, failure: 'HTTP 503' }
          : { inputTokens: referenceCount7(c), cachedInput: false, provider: 'Provider-Fresh', failure: null }),
      }),
    }),
  })
  const recOldFail = await screen1.check({ peerId: peerA, service: SERVICE }, bankOld)
  assert.equal(recOldFail.reference.count, null)
  const recFreshOk = await screen1.check({ peerId: peerA, service: SERVICE }, bankFresh)
  assert.equal(recFreshOk.outcome, 'inflated', recFreshOk.reason ?? '')
  assert.equal(recFreshOk.reference.text, textFresh)
  valid(JSON.parse(JSON.stringify(recFreshOk)) as InputOverheadV1, peerA)

  // Both banks healthy with distinct long texts: witness votes must stay scoped per bank.
  const screen2 = createInputOverheadScreen<typeof bankOld>({
    model: SERVICE,
    sellers: [{ peerId: peerA, service: SERVICE }, { peerId: peerB, service: SERVICE }],
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn,
    reference: async (bank) => measureInputOverheadReference({
      text: bank.referenceId === bankOld.referenceId ? textOld : textFresh,
      ask: async (contents) => ({
        upstream: null,
        results: contents.map((c) => ({ inputTokens: referenceCount7(c), cachedInput: false, provider: bank.providerPin, failure: null })),
      }),
    }),
  })
  const rOld = await screen2.check({ peerId: peerA, service: SERVICE }, bankOld)
  const rFresh = await screen2.check({ peerId: peerA, service: SERVICE }, bankFresh)
  assert.equal(rOld.reference.text, textOld)
  assert.equal(rFresh.reference.text, textFresh)
  assert.equal(rOld.outcome, 'inflated')
  assert.equal(rFresh.outcome, 'inflated')
  valid(JSON.parse(JSON.stringify(rOld)) as InputOverheadV1, peerA)
  valid(JSON.parse(JSON.stringify(rFresh)) as InputOverheadV1, peerA)
})

test('input-overhead witness whose configured alias appears before its built-in alias is admitted via the built-in alias even after caching an own-audit reply under the configured alias', async () => {
  const canonical = 'claude-opus-5.5'
  const configuredAlias = 'custom-opus-alias'
  const peerA = 'aa'.repeat(20)
  const peerW = 'bb'.repeat(20)
  const askedWitnessServices: string[] = []
  const signedById = new Map<string, { peerId: string; service: string; requestBase64: string; responseBase64: string }>()
  const fetchFn: typeof fetch = async (_url, init) => {
    const headers = new Headers(init?.headers)
    const peerId = headers.get('x-antseed-pin-peer')!
    const requestId = headers.get('x-antseed-request-id')!
    const rawBody = new TextDecoder().decode(init!.body as Uint8Array)
    const body = JSON.parse(rawBody) as { model: string; messages: Array<{ content: string }> }
    if (peerId === peerW) askedWitnessServices.push(body.model)
    const base = referenceCount7(body.messages[0]!.content)
    const tokens = peerId === peerA ? base + 6_501 : base
    const responseBody = JSON.stringify({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: tokens, completion_tokens: 1 } })
    signedById.set(requestId, {
      peerId,
      service: body.model,
      requestBase64: signedRequestBase64(requestId, init!.body as Uint8Array),
      responseBase64: Buffer.from(encodeHttpResponse({ requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(responseBody) })).toString('base64'),
    })
    return new Response(responseBody, { status: 200, headers: { 'content-type': 'application/json', 'x-antseed-request-id': requestId } })
  }
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified({ requestId }) {
      const ex = signedById.get(requestId)!
      return {
        requestId, status: 'verified',
        responseAuth: { version: 1 as const, requestId, sellerPeerId: ex.peerId, buyerPeerId: 'ff'.repeat(20), advertisedService: ex.service, channelId: `0x${'cc'.repeat(32)}`, provider: 'mock', statusCode: 200, requestHash: `0x${'11'.repeat(32)}`, responseHash: `0x${'22'.repeat(32)}`, responseStartedAt: 1, responseCompletedAt: 2, signature: `0x${'33'.repeat(65)}`, receivedAt: 3, verified: true, verificationError: null },
        signedPreimages: { encoding: 'antseed-http-codec-v1', signatureEncoding: 'antseed-response-auth-signing-v1', requestBase64: ex.requestBase64, responseBase64: ex.responseBase64, responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}` },
        failureReason: null,
      }
    },
    close() {},
  }
  const screen = createInputOverheadScreen<null>({
    model: canonical,
    sellers: [
      { peerId: peerA, service: canonical },
      { peerId: peerW, service: configuredAlias },
      { peerId: peerW, service: canonical },
    ],
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn,
    reference: async () => measureInputOverheadReference({
      text: generateInputOverheadText(fixedSequence(1)),
      ask: async (contents) => ({
        upstream: null,
        results: contents.map((c) => ({ inputTokens: referenceCount7(c), cachedInput: false, provider: 'Provider-A', failure: null })),
      }),
    }),
  })
  // Witness peer W is first audited under its configured alias, caching an inadmissible reply.
  await screen.check({ peerId: peerW, service: configuredAlias, serviceAliases: [canonical, configuredAlias] }, null)
  // Now audit target A under canonical: witness W must be asked under canonical and corroborate the flag.
  const record = await screen.check({ peerId: peerA, service: canonical, serviceAliases: [canonical, configuredAlias] }, null)
  assert.ok(askedWitnessServices.includes(canonical), `expected witness to be asked under built-in alias ${canonical}, saw ${JSON.stringify(askedWitnessServices)}`)
  assert.equal(record.outcome, 'inflated', record.reason ?? '')
  assert.equal(record.crowd?.backers.length, 1)
  assert.equal(record.crowd?.backers[0]?.service, canonical)
  const evidence = { target: { peerId: peerA, service: canonical }, reference: { referenceModel: canonical }, inputOverhead: JSON.parse(JSON.stringify(record)) as InputOverheadV1 }
  assert.doesNotThrow(() => validateStoredChecks(evidence, 'submit'))
  assert.doesNotThrow(() => validateStoredChecks(evidence, 'confirmer'))
})

test('inputOverheadPaid: only an ask billed at a price above 0 and outside the free allowance was paid for', () => {
  type Ask = InputOverheadV1['seller'][number]
  const ask = (inputUsdPerMillion: number | null, headers: Record<string, string> = {}, signedInputTokens = 5_000, cached: { cachedInputTokens?: number; cachedInputUsdPerMillion?: number } = {}): Ask => ({
    signedInputTokens,
    attemptCosts: inputUsdPerMillion === null ? [] : [{ inputTokens: signedInputTokens, inputUsdPerMillion, ...cached }],
    responseAuth: {
      status: 'verified',
      signedPreimages: { responseBase64: Buffer.from(encodeHttpResponse({ requestId: 'r', statusCode: 200, headers, body: new Uint8Array() })).toString('base64') },
    },
  }) as unknown as Ask
  const covered = ask(1, { 'x-antseed-free-tier': 'covered' })
  const record = { rule: INPUT_OVERHEAD_RULE, reference: { count: 5_000 } as InputOverheadReferenceV1 }
  const paid = (...seller: Ask[]) => inputOverheadPaid({ ...record, outcome: 'clean', seller })
  assert.deepEqual([paid(ask(1)), paid(ask(0)), paid(ask(null)), paid(covered), paid()], [true, false, false, false, false])
  // The last ask is the one that cleared the seller.
  assert.deepEqual([paid(covered, ask(1)), paid(ask(1), ask(0))], [true, false])
  // A flag stands on the asks over the line, in any place: one the buyer paid for is enough, and a paid one under the line is none.
  const flagged = (...seller: Ask[]) => inputOverheadPaid({ ...record, outcome: 'inflated', seller })
  const over = (price: number) => ask(price, {}, 9_000)
  assert.deepEqual([flagged(over(1), over(1)), flagged(over(1), covered), flagged(over(0), over(1))], [true, true, true])
  // Input read whole from the cache costs what the cached rate says, the input rate when there is none.
  const cached = (rate?: number, share = 1) => paid(ask(1, {}, 5_000, { cachedInputTokens: 5_000 * share, ...(rate === undefined ? {} : { cachedInputUsdPerMillion: rate }) }))
  assert.deepEqual([cached(0), cached(0, 0.5), cached(0.1), cached()], [false, true, true, true])
  assert.deepEqual([flagged(over(0), over(0)), flagged(over(0), ask(1, {}, 3_000))], [false, false])
})

test('input-overhead excludes signed free-allowance responses from paid verdicts in live judging and replay while keeping covered counts for witness comparisons', async () => {
  const text = generateInputOverheadText(fixedSequence(1))
  const ref = referenceCount7(text)
  const makeRef = async (): Promise<InputOverheadReferenceV1> => measureInputOverheadReference({
    text,
    ask: async (contents) => ({
      upstream: null,
      results: contents.map((c) => ({ inputTokens: referenceCount7(c), cachedInput: false, provider: 'Provider-A', failure: null })),
    }),
  })
  const makeHarness = (peers: Record<string, (call: number, content: string) => { tokens: number; freeAllowance: boolean }>) => {
    const calls = new Map<string, number>()
    const signedById = new Map<string, { peerId: string; service: string; requestBase64: string; responseBase64: string }>()
    const fetchFn: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers)
      const peerId = headers.get('x-antseed-pin-peer')!
      const requestId = headers.get('x-antseed-request-id')!
      const body = init!.body as Uint8Array
      const parsed = JSON.parse(new TextDecoder().decode(body)) as { model: string; messages: Array<{ content: string }> }
      const n = (calls.get(peerId) ?? 0) + 1
      calls.set(peerId, n)
      const reply = peers[peerId]!(n, parsed.messages[0]!.content)
      const responseBody = JSON.stringify({
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: reply.tokens, completion_tokens: 1 },
      })
      const signedHeaders: Record<string, string> = {
        'content-type': 'application/json',
        ...(reply.freeAllowance ? { 'x-antseed-free-tier': 'covered' } : {}),
      }
      signedById.set(requestId, {
        peerId,
        service: parsed.model,
        requestBase64: signedRequestBase64(requestId, body),
        responseBase64: Buffer.from(encodeHttpResponse({
          requestId, statusCode: 200, headers: signedHeaders, body: new TextEncoder().encode(responseBody),
        })).toString('base64'),
      })
      return new Response(responseBody, {
        status: 200,
        headers: { ...signedHeaders, 'x-antseed-request-id': requestId },
      })
    }
    const responseAuthReader: ResponseAuthReader = {
      async waitForVerified({ requestId }) {
        const ex = signedById.get(requestId)!
        return {
          requestId, status: 'verified',
          responseAuth: { version: 1 as const, requestId, sellerPeerId: ex.peerId, buyerPeerId: 'ff'.repeat(20), advertisedService: ex.service, channelId: `0x${'cc'.repeat(32)}`, provider: 'mock', statusCode: 200, requestHash: `0x${'11'.repeat(32)}`, responseHash: `0x${'22'.repeat(32)}`, responseStartedAt: 1, responseCompletedAt: 2, signature: `0x${'33'.repeat(65)}`, receivedAt: 3, verified: true, verificationError: null },
          signedPreimages: { encoding: 'antseed-http-codec-v1', signatureEncoding: 'antseed-response-auth-signing-v1', requestBase64: ex.requestBase64, responseBase64: ex.responseBase64, responseAuthSigningBase64: 'AA==', requestHash: `0x${'44'.repeat(32)}`, responseHash: `0x${'55'.repeat(32)}` },
          failureReason: null,
        }
      },
      close() {},
    }
    const screen = createInputOverheadScreen<null>({
      model: SERVICE,
      sellers: Object.keys(peers).map((peerId) => ({ peerId, service: SERVICE })),
      proxyBaseUrl: 'http://127.0.0.1:8390',
      responseAuthReader,
      limiter: new ConcurrencyLimiter(4),
      fetchFn,
      reference: makeRef,
    })
    return { screen, calls }
  }

  // (a1) Both audited probes covered by free allowance with over-line usage + corroborating witness -> inconclusive (NOT inflated / NOT clean).
  const allCoveredOver = makeHarness({
    a: () => ({ tokens: ref + 6_501, freeAllowance: true }),
    b: () => ({ tokens: ref, freeAllowance: false }),
  })
  const overRecord = await allCoveredOver.screen.check({ peerId: 'a', service: SERVICE }, null)
  assert.equal(overRecord.seller.length, 2)
  assert.equal(overRecord.outcome, 'inconclusive', `all-covered over-line must be inconclusive: ${overRecord.reason}`)
  assert.match(overRecord.reason ?? '', /free allowance/i)
  assert.equal(overRecord.crowd, undefined, 'all-covered seller must not query crowd')
  assert.equal(INPUT_OVERHEAD_CHECK.findings[0]!.ofRecord(overRecord), 'inconclusive')
  valid(JSON.parse(JSON.stringify(overRecord)) as InputOverheadV1, 'a')
  assert.throws(
    () => validateInputOverhead({ ...JSON.parse(JSON.stringify(overRecord)) as InputOverheadV1, outcome: 'inflated', reason: null }, { auditedPeerId: 'a', auditedService: SERVICE }),
    /does not follow/,
  )
  assert.throws(
    () => validateInputOverhead({ ...JSON.parse(JSON.stringify(overRecord)) as InputOverheadV1, outcome: 'clean', reason: null }, { auditedPeerId: 'a', auditedService: SERVICE }),
    /does not follow/,
  )

  // (a2) Both audited probes covered by free allowance with within-line usage -> inconclusive (free allowance never clears a paid finding),
  // while seller a's covered first ask is still reused as a cached witness vote when another seller on the same screen is audited.
  const allCoveredWithin = makeHarness({
    a: () => ({ tokens: ref, freeAllowance: true }),
    b: () => ({ tokens: ref + 6_501, freeAllowance: false }),
  })
  const withinRecord = await allCoveredWithin.screen.check({ peerId: 'a', service: SERVICE }, null)
  assert.equal(withinRecord.seller.length, 2)
  assert.equal(withinRecord.outcome, 'inconclusive', `all-covered within-line must not clear as clean: ${withinRecord.reason}`)
  assert.match(withinRecord.reason ?? '', /free allowance/i)
  valid(JSON.parse(JSON.stringify(withinRecord)) as InputOverheadV1, 'a')
  const aCallsAfterOwnAudit = allCoveredWithin.calls.get('a')
  const peerBFlaggedByCoveredA = await allCoveredWithin.screen.check({ peerId: 'b', service: SERVICE }, null)
  assert.equal(peerBFlaggedByCoveredA.outcome, 'inflated', peerBFlaggedByCoveredA.reason ?? '')
  assert.equal(peerBFlaggedByCoveredA.crowd?.backers.length, 1)
  assert.equal(peerBFlaggedByCoveredA.crowd?.backers[0]?.peerId, 'a')
  assert.equal(allCoveredWithin.calls.get('a'), aCallsAfterOwnAudit, 'peer a covered first ask must be reused as witness vote without re-asking')
  valid(JSON.parse(JSON.stringify(peerBFlaggedByCoveredA)) as InputOverheadV1, 'b')
  // Replay also rejects attaching a stored crowd to an all-covered record.
  assert.throws(
    () => validateInputOverhead(
      { ...JSON.parse(JSON.stringify(overRecord)) as InputOverheadV1, crowd: JSON.parse(JSON.stringify(peerBFlaggedByCoveredA.crowd)) },
      { auditedPeerId: 'a', auditedService: SERVICE },
    ),
    /stores a crowd/,
  )

  // (b1) Mixed: ask 1 covered within-line (does NOT clear) + ask 2 billable over-line + covered witness -> inflated live and on replay.
  const coveredWithinThenBillableOver = makeHarness({
    a: (call) => (call === 1 ? { tokens: ref, freeAllowance: true } : { tokens: ref + 6_501, freeAllowance: false }),
    b: () => ({ tokens: ref, freeAllowance: true }),
  })
  const mixedFlag1 = await coveredWithinThenBillableOver.screen.check({ peerId: 'a', service: SERVICE }, null)
  assert.equal(mixedFlag1.seller.length, 2)
  assert.equal(mixedFlag1.outcome, 'inflated', mixedFlag1.reason ?? '')
  assert.equal(mixedFlag1.crowd?.backers.length, 1, 'covered witness still corroborates the reference')
  assert.match(describeInputOverhead(mixedFlag1), /on each of 1 billable ask, over the line/)
  assert.doesNotMatch(describeInputOverhead(mixedFlag1), /\(none within the line\)/)
  valid(JSON.parse(JSON.stringify(mixedFlag1)) as InputOverheadV1, 'a')

  // (b2) Mixed: ask 1 billable over-line + ask 2 covered within-line (does NOT clear) -> inflated live and on replay.
  const billableOverThenCoveredWithin = makeHarness({
    a: (call) => (call === 1 ? { tokens: ref + 6_501, freeAllowance: false } : { tokens: ref, freeAllowance: true }),
    b: () => ({ tokens: ref, freeAllowance: false }),
  })
  const mixedFlag2 = await billableOverThenCoveredWithin.screen.check({ peerId: 'a', service: SERVICE }, null)
  assert.equal(mixedFlag2.seller.length, 2)
  assert.equal(mixedFlag2.outcome, 'inflated', mixedFlag2.reason ?? '')
  valid(JSON.parse(JSON.stringify(mixedFlag2)) as InputOverheadV1, 'a')

  // (b3) Mixed: ask 1 covered over-line (does NOT trigger) + ask 2 billable within-line -> clean live and on replay.
  const coveredOverThenBillableWithin = makeHarness({
    a: (call) => (call === 1 ? { tokens: ref + 6_501, freeAllowance: true } : { tokens: ref, freeAllowance: false }),
    b: () => ({ tokens: ref, freeAllowance: false }),
  })
  const mixedClean = await coveredOverThenBillableWithin.screen.check({ peerId: 'a', service: SERVICE }, null)
  assert.equal(mixedClean.seller.length, 2)
  assert.equal(mixedClean.outcome, 'clean', mixedClean.reason ?? '')
  valid(JSON.parse(JSON.stringify(mixedClean)) as InputOverheadV1, 'a')

  // (b4) Mixed: ask 1 covered over-line (does NOT trigger) + ask 2 billable under-line -> inconclusive (under, NOT inflated).
  const coveredOverThenBillableUnder = makeHarness({
    a: (call) => (call === 1 ? { tokens: ref + 6_501, freeAllowance: true } : { tokens: ref - 1_500, freeAllowance: false }),
    b: () => ({ tokens: ref, freeAllowance: false }),
  })
  const mixedUnder = await coveredOverThenBillableUnder.screen.check({ peerId: 'a', service: SERVICE }, null)
  assert.equal(mixedUnder.seller.length, 2)
  assert.equal(mixedUnder.outcome, 'inconclusive', mixedUnder.reason ?? '')
  assert.equal(mixedUnder.crowd, undefined)
  valid(JSON.parse(JSON.stringify(mixedUnder)) as InputOverheadV1, 'a')
})

test('an encrypted signed request (antseed_e2e) with plaintext usage is rejected at run time and never poisons crowd validation', async () => {
  const encryptedEnvelope = new TextEncoder().encode(JSON.stringify({
    model: SERVICE,
    stream: false,
    max_tokens: 1,
    antseed_e2e: { v: 3, recipients: [], ct: 'opaque-ciphertext' },
  }))
  const signed = new Map<string, number>()
  const bodies = new Map<string, Uint8Array>()
  const encryptedPeers = new Set(['c'])
  const fetchFn: typeof fetch = async (_url, init) => {
    const headers = new Headers(init?.headers)
    const requestId = headers.get('x-antseed-request-id')!
    const peer = headers.get('x-antseed-pin-peer')!
    const rawBody = init!.body as Uint8Array
    const content = (JSON.parse(new TextDecoder().decode(rawBody)) as { messages: Array<{ content: string }> }).messages[0]!.content
    bodies.set(requestId, encryptedPeers.has(peer) ? encryptedEnvelope : rawBody)
    signed.set(requestId, referenceCount7(content))
    return Response.json({}, {
      headers: {
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': '100',
        'x-antseed-output-tokens': '1',
        'x-antseed-total-tokens': '101',
        'x-antseed-input-usd-per-million': '1',
        'x-antseed-output-usd-per-million': '2',
        'x-antseed-estimated-cost-usd': '0.000102',
      },
    })
  }
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified(input) {
      const tokens = signed.get(input.requestId)!
      return {
        requestId: input.requestId,
        status: 'verified',
        responseAuth: signedRecord(input),
        signedPreimages: {
          encoding: 'antseed-http-codec-v1',
          signatureEncoding: 'antseed-response-auth-signing-v1',
          requestBase64: signedRequestBase64(input.requestId, bodies.get(input.requestId)),
          responseBase64: Buffer.from(encodeHttpResponse({
            requestId: input.requestId,
            statusCode: 200,
            headers: {},
            body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: tokens } })),
          })).toString('base64'),
          responseAuthSigningBase64: 'AA==',
          requestHash: `0x${'44'.repeat(32)}`,
          responseHash: `0x${'55'.repeat(32)}`,
        },
        failureReason: null,
      }
    },
    close() {},
  }
  const screen = createInputOverheadScreen<null>({
    sellers: [{ peerId: 'a', service: SERVICE }, { peerId: 'b', service: SERVICE }, { peerId: 'c', service: SERVICE }],
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn,
    reference: async () => measureInputOverheadReference({ ask: referenceAsk() }),
  })

  // Plaintext audited seller `a` with plaintext backer `b` and encrypted crowd seller `c`: `c` is left unmeasured and excluded from backers.
  const cleanRecord = await screen.check({ peerId: 'a', service: SERVICE }, null)
  assert.equal(cleanRecord.outcome, 'clean', cleanRecord.reason ?? '')
  assert.deepEqual(cleanRecord.crowd!.backers.map((entry) => entry.peerId), ['b'])
  assert.equal(cleanRecord.crowd!.counts.includes(null), true)
  valid(JSON.parse(JSON.stringify(cleanRecord)) as InputOverheadV1, 'a')

  // Audited seller `c` itself signing an encrypted request: stays unmeasured/inconclusive and validates cleanly.
  const encryptedAudited = await screen.check({ peerId: 'c', service: SERVICE }, null)
  assert.equal(encryptedAudited.outcome, 'inconclusive')
  assert.equal(encryptedAudited.seller[0]!.signedInputTokens, null)
  assert.equal(encryptedAudited.seller[0]!.failureReason, 'the request the seller signed is not the call\'s request')
  valid(JSON.parse(JSON.stringify(encryptedAudited)) as InputOverheadV1, 'c')

  // Tampering the encrypted seller's stored count to claim the plaintext response usage still fails replay validation.
  const tampered = JSON.parse(JSON.stringify(encryptedAudited)) as InputOverheadV1
  tampered.seller[0]!.signedInputTokens = tampered.reference.count!
  assert.throws(
    () => validateInputOverhead(tampered, { auditedPeerId: 'c', auditedService: SERVICE }),
    /input overhead check: the seller's signed request is not the long text/,
  )
})
