import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { KBF_THINKING_PREFILL, computeReferenceId, discoverThinkingSuppression, type KbfReferenceV1 } from '@antseed/fingerprints'
import { resolveThinking } from '../../audit-thinking.js'
import { validateStoredChecks } from '../../audit-checks.js'
import { ConcurrencyLimiter } from '../../audit-concurrency.js'
import type { MethodEnv, MethodRun } from '../../audit-method.js'
import { prepareAuditPublication } from '../../ipfs-publication.js'
import { referenceFixture } from '../../model-audit-fixtures.test-support.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import type { RequestSpendReader } from '../../spend-reader.js'
import type { SellerClock } from '../shared/seller-clock.js'
import { totalClock } from '../shared/seller-clock.test-support.js'
import { BILLING_RULE, cacheJudged, fairUsageMicroUsd, judgeBillingCanary, maxAcceptableClaimMicroUsd } from './billing-judge.js'
import { NONCE_PREFIX_MAX_CHARS, WORKSPACE_SHAPE_COUNT, systemPrompt } from './billing-prompts.js'
import { readBillingExchange, readSignedBillingUsage } from './billing-usage.js'
import {
  BILLING_SESSIONS,
  billingCacheKey,
  billingCallRequest,
  billingCanaryInput,
  billingCost,
  billingFingerprint,
  billingNeedsCrowd,
  billingPaidRequests,
  billingReferenceKept,
  billingReferencePlan,
  billingRequestCount,
  billingSessionCalls,
  billingSkeleton,
  createBillingScreen,
  describeBillingFlag,
  describeBillingSummary,
  isBillingRecord,
  measureBillingReference,
  runBilling,
  billingCacheUnjudged,
  billingInputUnjudged,
  billingPaidFindings,
  billingOutputUnjudged,
  STOPPED_BEFORE_BILLING,
  STOPPED_DURING_BILLING,
  summarizeBilling,
  thinkingLeavesReasoningOn,
  validateBilling,
  type BillingCallV1,
  type BillingReferenceAsk,
  type BillingReferenceV1,
  type BillingV1,
} from './billing.js'
import { REFERENCE_ROUTE_AMBIGUOUS } from '../tokens/tokenizer-precheck.js'
import { BILLING_CHECK, keepsCarriedBillingRecord } from './method.js'
import type { OutputRequestThinking } from '../shared/output-usage.js'
import { SIGNED_REQUEST_TRIES, sendSignedRequest, signedExchange, signedRequestFailure, waitUnlessStopped, type SignedSellerRequestV1 } from '../shared/signed-seller-request.js'
import { MOCK_PRICES, answerBody, densityTokenizer, mockBuyerProxy, mockPromptOf, mockReferenceAsk, mockSeller, sellerWallet, signExchange, type MockSellerBehaviour, type MockTokenizer } from './billing.test-support.js'

const SERVICE = 'claude-sonnet-5'
const GPT = 'gpt-5'
/** No wait before the reference is asked again for an ask that reported no input. */
const NO_RETRY_WAIT = { retryDelayMs: 0 }
const NO_WAIT = { gapMs: () => 0, pause: async () => {}, ...NO_RETRY_WAIT }

/** A JSON round trip: what `verifier submit` and a confirming auditor read. */
const stored = (record: BillingV1): BillingV1 => JSON.parse(JSON.stringify(record)) as BillingV1

/** `validateBilling` as an audit calls it: the seller audited as the service its record was asked as. */
const validateAudited = (record: BillingV1, context: { auditedPeerId: string }): void => (
  validateBilling(record, { ...context, auditedService: record.service })
)

interface Seller { behaviour: MockSellerBehaviour; service?: string }

/**
 * The billing check of one audited seller among the model's sellers behind a mock buyer proxy: every seller signs its
 * answers; `others` are the model's other sellers, asked for the crowd when an accusation rests on the reference.
 */
async function audit(audited: Seller, options: {
  others?: Seller[]
  reference?: Parameters<typeof mockReferenceAsk>[0]
  /** The buyer's spend feed, read through the proxy the audit runs behind. */
  spend?: (proxy: ReturnType<typeof mockBuyerProxy>) => RequestSpendReader
  spendTag?: string
  /** How long the check waits for the spend rows in all. */
  spendTimeoutMs?: number
  /** Crowd deadline in ms. */
  crowdTimeLimitMs?: number
  /** Changes a request's body on its way to the seller, which signs the changed body. */
  alter?: NonNullable<Parameters<typeof mockBuyerProxy>[1]>['alter']
  /** The seller's thinking setting, as its audit found it on Chat. */
  thinking?: { suppression: OutputRequestThinking | null; unsuppressed: boolean }
  /** What the buyer proxy does on the way, in place of the mock proxy's own fetch. */
  fetch?: (proxy: ReturnType<typeof mockBuyerProxy>) => typeof fetch
  /** Where the ResponseAuth of each request is read, in place of the mock proxy's own reader. */
  reader?: (proxy: ReturnType<typeof mockBuyerProxy>, audited: string) => ResponseAuthReader
  /** The seller's advertised prices; `MOCK_PRICES` by default. */
  pricing?: { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number }
  /** The audited seller's clock. */
  clock?: SellerClock
  /** How the reference counts the delivered answers, from the mock reference's own ask. */
  answers?: (ask: BillingReferenceAsk) => BillingReferenceAsk
} = {}) {
  const wallets = [audited, ...(options.others ?? [])].map((seller) => ({ seller, wallet: sellerWallet() }))
  const proxy = mockBuyerProxy(
    new Map(wallets.map(({ seller, wallet }) => [wallet.peerId, { behaviour: seller.behaviour, wallet, service: seller.service ?? SERVICE }])),
    options.alter ? { alter: options.alter } : {},
  )
  const ask = mockReferenceAsk(options.reference)
  const screen = createBillingScreen<null>({
    ...NO_WAIT,
    sellers: wallets.map(({ seller, wallet }) => ({ peerId: wallet.peerId, service: seller.service ?? SERVICE, protocols: seller.behaviour.protocols })),
    reference: async (_settings, sanitizeProvider) => measureBillingReference({ ask, sanitizeProvider, ...NO_RETRY_WAIT }),
    askAnswers: () => (options.answers ? options.answers(ask) : ask),
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader: options.reader ? options.reader(proxy, wallets[0]!.wallet.peerId) : proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn: options.fetch ? options.fetch(proxy) : proxy.fetchFn,
    ...(options.spend ? { spendReader: options.spend(proxy) } : {}),
    ...(options.spendTag ? { spendTag: options.spendTag } : {}),
    ...(options.spendTimeoutMs !== undefined ? { spendTimeoutMs: options.spendTimeoutMs } : {}),
    ...(options.crowdTimeLimitMs !== undefined ? { crowdTimeLimitMs: options.crowdTimeLimitMs } : {}),
  })
  const peerId = wallets[0]!.wallet.peerId
  const record = await screen.check(
    { peerId, service: audited.service ?? SERVICE, serviceAliases: [], protocols: audited.behaviour.protocols, pricing: options.pricing ?? MOCK_PRICES },
    null,
    options.thinking ?? { suppression: null, unsuppressed: false },
    options.clock,
  )
  return { record, peerId, proxy, ask, wallets }
}

const codes = (record: BillingV1): string[] => record.judgement?.findings.map((finding) => finding.code) ?? []

const MESSAGES: MockSellerBehaviour = { protocols: ['anthropic-messages'], cache: 'exact' }
const RESPONSES: MockSellerBehaviour = { protocols: ['openai-responses', 'openai-chat-completions'], cache: 'exact' }
const CHAT_CLAUDE: MockSellerBehaviour = { protocols: ['openai-chat-completions'], cache: 'exact' }
const HONEST_BACKER: Seller = { behaviour: { protocols: ['openai-chat-completions'], cache: 'exact' } }

test('the skeleton plans two growing sessions of eight calls and the seven-call edit session, edits where the rule says', () => {
  const skeleton = billingSkeleton('0123456789abcdef')
  const plans = BILLING_SESSIONS.map((session) => billingSessionCalls(skeleton, session.id, 'fedcba9876543210'))
  assert.deepEqual(plans.map((calls) => calls.length), [8, 8, 7])
  const edit = plans[2]!
  assert.deepEqual(edit.map((call) => [call.call, call.kind, call.edit?.of ?? null, call.edit?.scope ?? null]), [
    [1, 'cold', null, null], [2, 'warm', null, null], [3, 'warm', null, null],
    [4, 'edit', 3, 'later-message'], [5, 'edit', 2, 'system'], [6, 'edit', 2, 'full'], [7, 'edit', 3, 'branch'],
  ])
  // The later-message edit leaves the system prompt and the first turn untouched; the system edit cuts inside the system prompt.
  assert.equal(edit[3]!.view.system, edit[2]!.view.system)
  assert.equal(edit[3]!.view.turns[0]!.user, edit[2]!.view.turns[0]!.user)
  assert.notEqual(edit[3]!.view.turns[1]!.user, edit[2]!.view.turns[1]!.user)
  assert.ok(edit[3]!.edit!.kept > 0.5 && edit[3]!.edit!.kept < 1)
  assert.notEqual(edit[4]!.view.system, edit[1]!.view.system)
  // The system edit keeps the nonce in front: it leads line 1 within its first `NONCE_PREFIX_MAX_CHARS` characters.
  const leads = (system: string) => { const at = system.split('\n', 1)[0]!.indexOf('fedcba9876543210'); return at >= 0 && at <= NONCE_PREFIX_MAX_CHARS }
  assert.ok(leads(edit[4]!.view.system), edit[4]!.view.system.slice(0, 40))
  assert.equal(edit[5]!.edit!.kept, 0)
  // Every session leads with its own nonce, in place of the skeleton's, and the skeleton's is gone.
  for (const calls of plans) {
    assert.ok(leads(calls[0]!.view.system), calls[0]!.view.system.slice(0, 40))
    assert.ok(!calls[0]!.view.system.includes('0123456789abcdef'))
  }
  // The reference plan holds every ask once.
  const plan = billingReferencePlan(skeleton)
  assert.equal(new Set(plan.asks.map((ask) => ask.key)).size, plan.asks.length)
  assert.equal(plan.formulas.size, 23)
})

test('a Messages seller is probed natively on /v1/messages with anthropic-version and breakpoints, and an honest cache is clean at h above 0.9', async () => {
  const { record, peerId, proxy } = await audit({ behaviour: MESSAGES })
  const sent = proxy.requests.filter((request) => request.peerId === peerId)
  assert.equal(sent.length, 23)
  assert.ok(sent.every((request) => request.path === '/v1/messages' && request.headers['anthropic-version'] === '2023-06-01'))
  const first = sent[0]!.body as { system: Array<{ cache_control?: unknown }>; messages: Array<{ content: Array<{ cache_control?: unknown }> }> }
  assert.deepEqual(first.system[0]!.cache_control, { type: 'ephemeral' })
  assert.deepEqual(first.messages.at(-1)!.content.at(-1)!.cache_control, { type: 'ephemeral' })
  assert.equal(record.variant, 'messages+cc')
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  assert.ok(record.judgement!.cache.h! >= 0.9, `h ${record.judgement!.cache.h}`)
  assert.equal(record.judgement!.cache.branchHits, 1)
  assert.ok(!codes(record).includes('FIRST_CALL_READ'))
  validateAudited(stored(record), { auditedPeerId: peerId })
  const summary = summarizeBilling(record)
  assert.equal(summary.path, '/v1/messages')
  assert.equal(summary.protocol, 'messages+cc')
  assert.deepEqual(BILLING_CHECK.summarize(stored(record)), summary)
  assert.equal(billingPaidRequests(record).length, 23)
})

test('a Responses seller is probed on /v1/responses with store false and a cache key, and its input_tokens_details.cached_tokens is read as part of the input', async () => {
  const { record, peerId, proxy } = await audit({ behaviour: RESPONSES, service: GPT })
  const sent = proxy.requests.filter((request) => request.peerId === peerId)
  assert.ok(sent.every((request) => request.path === '/v1/responses'))
  assert.equal(sent[0]!.body['store'], false)
  // An opaque key derived from both the session's secret salt (never sent on the wire) and its nonce: a seller cannot
  // recompute it from the wire nonce to recognise the check, while validateBilling rebuilds it from the stored salt.
  const sentKey = String(sent[0]!.body['prompt_cache_key'])
  const firstSession = record.sessions[0]!
  assert.match(sentKey, /^[0-9a-f]{24}$/)
  assert.equal(sentKey, billingCacheKey(firstSession.nonce, firstSession.requestIdSalt))
  assert.notEqual(sentKey, createHash('sha256').update(`billing-cache-key-${firstSession.nonce}`).digest('hex').slice(0, 24))
  assert.equal(billingCacheKey('fedcba9876543210', '00112233445566778899aabbccddeeff'), billingCacheKey('fedcba9876543210', '00112233445566778899aabbccddeeff'))
  assert.notEqual(billingCacheKey('fedcba9876543210', '00112233445566778899aabbccddeeff'), billingCacheKey('0123456789abcdef', '00112233445566778899aabbccddeeff'))
  assert.notEqual(billingCacheKey('fedcba9876543210', '00112233445566778899aabbccddeeff'), billingCacheKey('fedcba9876543210', 'ffeeddccbbaa99887766554433221100'))
  assert.ok((sent[0]!.body['max_output_tokens'] as number) >= 256)
  assert.equal(record.variant, 'responses+key')
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  const warm = record.sessions[0]!.calls[1]!
  const previous = record.sessions[0]!.calls[0]!
  // The read is a part of input_tokens: never added to it, never dropped.
  assert.ok(warm.usage!.cachedRead > 0 && warm.usage!.cachedRead < warm.usage!.totalInput)
  assert.equal(warm.usage!.totalInput, warm.refPrompt)
  assert.equal(warm.usage!.cachedRead, previous.usage!.totalInput - 3)
  assert.ok(record.judgement!.cache.h! >= 0.9)
  validateAudited(stored(record), { auditedPeerId: peerId })
  // Tampering the session secret changes the expected prompt_cache_key and fails signed-request validation.
  const wrongSalt = stored(record)
  wrongSalt.sessions[0]!.requestIdSalt = firstSession.requestIdSalt.startsWith('0') ? `1${firstSession.requestIdSalt.slice(1)}` : `0${firstSession.requestIdSalt.slice(1)}`
  assert.throws(() => validateAudited(wrongSalt, { auditedPeerId: peerId }), /not the call's request|attempt schedule/)
})

test('a Chat-only Claude seller is sent breakpoints, and one that refuses them with HTTP 400 is asked again without them, clean', async () => {
  const accepting = await audit({ behaviour: CHAT_CLAUDE })
  assert.equal(accepting.record.variant, 'chat+cc')
  assert.equal(accepting.record.outcome, 'clean', accepting.record.reason ?? '')
  assert.ok(accepting.record.sessions.every((session) => !session.breakpointsDropped && session.variant === 'chat+cc'))
  validateAudited(stored(accepting.record), { auditedPeerId: accepting.peerId })

  const { record, peerId, proxy } = await audit({ behaviour: { ...CHAT_CLAUDE, rejectChatCacheControl: true } })
  const sent = proxy.requests.filter((request) => request.peerId === peerId)
  assert.equal(sent.length, 24)
  const [refused, retried] = sent as [typeof sent[0], typeof sent[0]]
  assert.ok(JSON.stringify(refused.body).includes('cache_control'))
  assert.ok(!JSON.stringify(retried.body).includes('cache_control'))
  assert.equal(record.sessions[0]!.refused?.statusCode, 400)
  assert.ok(record.sessions.every((session) => session.breakpointsDropped && session.variant === 'chat'))
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  assert.equal(summarizeBilling(record).breakpointsDropped, true)
  validateAudited(stored(record), { auditedPeerId: peerId })
  // The refused request is paid for with the rest.
  assert.equal(billingPaidRequests(record).length, 24)
})

test('a plain Chat seller of a non-Claude model gets no breakpoints', async () => {
  const { record, peerId, proxy } = await audit({ behaviour: { protocols: ['openai-chat-completions'], cache: 'exact' }, service: GPT })
  assert.equal(record.variant, 'chat')
  assert.ok(proxy.requests.filter((request) => request.peerId === peerId).every((request) => !JSON.stringify(request.body).includes('cache_control')))
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('a seller whose upstream starts every prompt with a fixed 3,000-token prompt the reference has too is clean, with no first-call read', async () => {
  const { record, peerId } = await audit({ behaviour: { ...MESSAGES, preamble: 3_000 } }, { reference: { preamble: 3_000 } })
  assert.equal(record.reference.firstCallCached, 3_000)
  assert.equal(record.sessions[0]!.calls[0]!.usage!.cachedRead, 3_000)
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  assert.ok(!codes(record).includes('FIRST_CALL_READ'))
  assert.ok(!codes(record).includes('READ_PAST_EDIT'))
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('a seller billing input above the prompt from call 2 on is a flag when another seller backs the reference, undecided when none does', async () => {
  const inflating: Seller = { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }
  const backed = await audit(inflating, { others: [HONEST_BACKER] })
  assert.equal(backed.record.outcome, 'flag', backed.record.reason ?? '')
  assert.ok(backed.record.judgement!.diffFindings.includes('INFLATED_INPUT'))
  assert.equal(backed.record.crowd?.backers.length, 1)
  assert.match(describeBillingFlag(backed.record), /^billing check \(billing-v1\): billing: input billed above the prompt \(INFLATED_INPUT\)/)
  validateAudited(stored(backed.record), { auditedPeerId: backed.peerId })

  const alone = await audit(inflating)
  assert.equal(alone.record.outcome, 'inconclusive')
  assert.ok(codes(alone.record).includes('REFERENCE_NOT_BACKED'))
  validateAudited(stored(alone.record), { auditedPeerId: alone.peerId })
})

test('a Chat seller billing output above its short answers is a flag once the reference counts the answers', async () => {
  // Chat calls carry the seller's thinking setting, so output that itemises no reasoning is judged there.
  const { record, peerId, ask } = await audit(
    { behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 30 } },
    { others: [HONEST_BACKER], thinking: { suppression: { overrides: { reasoning_effort: 'none' } }, unsuppressed: false } },
  )
  assert.equal(record.variant, 'chat+cc')
  assert.equal(record.reasoningUnsuppressed, false)
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  assert.ok(record.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
  assert.ok(record.answers.length >= 2)
  assert.ok(ask.asked > billingReferencePlan(billingSkeleton(record.reference.seed)).asks.length)
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('a seller that reads its cache past the edits is a flag (READ_PAST_EDIT), the later-message edit among them', async () => {
  // Its first calls read too, so the fixed-prefix rule is decided on the reference, which another seller backs.
  const { record, peerId } = await audit({ behaviour: { ...MESSAGES, cache: 'blind' } }, { others: [HONEST_BACKER] })
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  assert.ok(record.judgement!.diffFindings.includes('READ_PAST_EDIT'))
  const pastEdit = record.judgement!.findings.find((finding) => finding.code === 'READ_PAST_EDIT')!
  assert.ok(pastEdit.calls.includes('x1#4'), pastEdit.calls.join(','))
  assert.equal(record.judgement!.cache.verdict, 'impossible-usage')
  // Each partial edit is judged on the reference's count of its unchanged prefix, so the accusation can stand.
  const edits = record.sessions.find((session) => session.id === 'x1')!.calls.filter((call) => call.edit && call.edit.kept < 1)
  assert.ok(edits.length === 3 && edits.every((call) => typeof call.refKept === 'number'), JSON.stringify(edits.map((call) => call.refKept)))
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('without a reference the seller is not asked, the check is undecided, and inactive for the model', async () => {
  const { record, peerId, proxy } = await audit({ behaviour: MESSAGES }, { reference: { fail: true } })
  assert.equal(record.outcome, 'inconclusive')
  assert.match(record.reason ?? '', /^no reference to compare with/)
  assert.equal(proxy.requests.length, 0)
  assert.deepEqual(record.sessions, [])
  validateAudited(stored(record), { auditedPeerId: peerId })
  assert.equal(BILLING_CHECK.findings[0]!.inactiveOfRecord!(record)?.cause, 'run')
})

test('the reference asks are one plan per model and run, measured once for every seller', async () => {
  const ask = mockReferenceAsk()
  let measured = 0
  const reference = async (_settings: null, sanitizeProvider: Parameters<typeof measureBillingReference>[0]['sanitizeProvider']): Promise<BillingReferenceV1> => {
    measured += 1
    return measureBillingReference({ ask, sanitizeProvider })
  }
  const a = sellerWallet()
  const b = sellerWallet()
  const proxy = mockBuyerProxy(new Map([a, b].map((wallet) => [wallet.peerId, { behaviour: MESSAGES, wallet, service: SERVICE }])))
  const screen = createBillingScreen<null>({
    ...NO_WAIT, sellers: [a, b].map((wallet) => ({ peerId: wallet.peerId, service: SERVICE })), reference,
    proxyBaseUrl: 'http://127.0.0.1:8390', responseAuthReader: proxy.responseAuthReader, limiter: new ConcurrencyLimiter(4), fetchFn: proxy.fetchFn,
  })
  const thinking = { suppression: null, unsuppressed: false }
  const [first, second] = await Promise.all([a, b].map((wallet) => screen.check({ peerId: wallet.peerId, service: SERVICE, protocols: MESSAGES.protocols }, null, thinking)))
  assert.equal(measured, 1)
  assert.equal(first!.reference.seed, second!.reference.seed)
  assert.notEqual(first!.sessions[0]!.nonce, second!.sessions[0]!.nonce)
  assert.equal(ask.asked, billingReferencePlan(billingSkeleton(first!.reference.seed)).asks.length)
})

test('validateBilling recomputes every claim from the signed bytes and refuses a tampered record', async () => {
  const flagged = await audit({ behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }, { others: [HONEST_BACKER] })
  const clean = await audit({ behaviour: MESSAGES })
  const tamper = (base: BillingV1, change: (record: BillingV1) => void): BillingV1 => {
    const copy = stored(base)
    change(copy)
    return copy
  }
  const refusals: ReadonlyArray<[string, BillingV1, BillingV1, RegExp]> = [
    ['a lowered input total', flagged.record, tamper(flagged.record, (record) => { record.sessions[0]!.calls[3]!.usage!.totalInput -= 1_500 }), /usage is not the one in its signed response/],
    ['a raised cache read', clean.record, tamper(clean.record, (record) => { record.sessions[0]!.calls[2]!.usage!.cachedRead += 100 }), /usage is not the one in its signed response/],
    ['a flag turned clean', flagged.record, tamper(flagged.record, (record) => { record.outcome = 'clean'; record.reason = null }), /outcome clean does not follow/],
    ['a judgement rewritten', flagged.record, tamper(flagged.record, (record) => { record.judgement!.diffFindings = [] }), /judgement does not follow/],
    ['a request counted twice', clean.record, tamper(clean.record, (record) => { record.sessions[0]!.calls[1]!.requestIds.push(record.sessions[0]!.calls[0]!.requestIds[0]!) }), /counts one request more than once/],
    ['an edit share changed', clean.record, tamper(clean.record, (record) => { record.sessions[2]!.calls[3]!.edit!.kept = 0.2 }), /is not the rule's call/],
    ['a reference count changed', clean.record, tamper(clean.record, (record) => { record.sessions[1]!.calls[4]!.refPrompt! += 500 }), /reference count does not follow/],
    ['a reference ask changed', clean.record, tamper(clean.record, (record) => { record.reference.asks[2]!.inputTokens! += 500 }), /reference's count does not follow|reference count does not follow/],
    ['a variant the seller does not advertise', clean.record, tamper(clean.record, (record) => { record.protocols = ['openai-chat-completions'] }), /another API than the ones it advertises/],
    ['a session nonce swapped', clean.record, tamper(clean.record, (record) => { record.sessions[1]!.nonce = record.sessions[0]!.nonce }), /fresh nonce/],
    ['a signed request swapped between calls', clean.record, tamper(clean.record, (record) => {
      const calls = record.sessions[0]!.calls
      ;[calls[1]!.responseAuth, calls[2]!.responseAuth] = [calls[2]!.responseAuth, calls[1]!.responseAuth]
      ;[calls[1]!.usage, calls[2]!.usage] = [calls[2]!.usage, calls[1]!.usage]
      ;[calls[1]!.requestIds, calls[2]!.requestIds] = [calls[2]!.requestIds, calls[1]!.requestIds]
    }), /signed request is not the call's request/],
    ['a backer named as another seller', flagged.record, tamper(flagged.record, (record) => { record.crowd!.backers[0]!.peerId = sellerWallet().peerId }), /backing seller 1: its response is not signed by it/],
    ['a crowd without its backer', flagged.record, tamper(flagged.record, (record) => { record.crowd!.backers = [] }), /holds the signed answers of 0/],
    ['a crowd on a clean record', clean.record, tamper(clean.record, (record) => { record.crowd = stored(flagged.record).crowd! }), /crowd no accusation rests on/],
    ['an unknown rule', clean.record, tamper(clean.record, (record) => { (record.rule as { minWarmCalls: number }).minWarmCalls = 1 }), /unknown rule/],
    ['a call the plan does not have', clean.record, tamper(clean.record, (record) => { record.sessions[0]!.calls.push(stored(clean.record).sessions[0]!.calls[0]!) }), /more calls than the rule has|is not the rule's call/],
  ]
  for (const [name, base, tampered, message] of refusals) {
    validateAudited(stored(base), { auditedPeerId: base === flagged.record ? flagged.peerId : clean.peerId })
    assert.throws(() => validateAudited(tampered, { auditedPeerId: base === flagged.record ? flagged.peerId : clean.peerId }), message, name)
  }
  // The audited seller cannot back its own accusation.
  assert.throws(() => validateAudited(stored(flagged.record), { auditedPeerId: flagged.record.crowd!.backers[0]!.peerId }), /is the audited seller/)
})

test('validateBilling refuses a record asked as another service than the one audited', async () => {
  const { record, peerId } = await audit({ behaviour: MESSAGES })
  const check = (auditedService: string, model?: string) => validateBilling(stored(record), { auditedPeerId: peerId, auditedService, ...(model ? { model } : {}) })
  check(SERVICE)
  check(`anthropic/${SERVICE}`)
  // The record's own service name picks the API and the breakpoints it is judged with: a Claude name on another model's
  // seller would choose them for it.
  assert.throws(() => check(GPT), /asked as another service than the one audited/)
  assert.throws(() => check(GPT, GPT), /asked as another service than the one audited/)
})

test('a stored record keeps its shape, and the fingerprint is stable JSON with the rule and the judge', () => {
  assert.equal(isBillingRecord({}), false)
  const fingerprint = billingFingerprint()
  assert.deepEqual(fingerprint['rule'], BILLING_RULE)
  assert.equal(JSON.stringify(fingerprint), JSON.stringify(billingFingerprint()))
  assert.ok(fingerprint['judge'])
  const shapes = fingerprint['workspaceShapes'] as Array<[number, string, string]>
  assert.equal(shapes.length, WORKSPACE_SHAPE_COUNT)
  assert.deepEqual(shapes.map(([shape]) => shape), Array.from({ length: WORKSPACE_SHAPE_COUNT }, (_, shape) => shape))
  assert.equal(new Set(shapes.map(([, , hash]) => hash)).size, WORKSPACE_SHAPE_COUNT)
  const keys = fingerprint['cacheKey'] as string[]
  assert.equal(keys.length, 2)
  assert.notEqual(keys[0], keys[1])
  assert.deepEqual(fingerprint['variants'], ['messages+cc', 'messages+cc', 'chat', 'responses+key', 'chat+cc', 'chat', 'chat'])
  // Only a level other than none, or nothing suppressed (bare / bare-expanded), leaves reasoning on.
  assert.deepEqual(fingerprint['reasoningOn'], [
    [null, false],
    ['chat-reasoning-effort-none', false], ['chat-reasoning-effort-minimal', true], ['chat-reasoning-effort-low', true],
    ['reasoning-effort-none', false], ['reasoning-effort-minimal', true], ['reasoning-effort-low', true],
    ['disable-thinking', false], ['enable-thinking-false', false], ['prefill', false], ['bare', true], ['bare-expanded', true],
    ['chat-reasoning-effort-low', false],
  ])
})

test('a stored setting leaves reasoning on by the members it sends, and by its strategy name only when it sends none', () => {
  const on = (thinking: unknown) => thinkingLeavesReasoningOn(thinking as OutputRequestThinking)
  const leftOn = ['chat-reasoning-effort-low', 'chat-reasoning-effort-minimal', 'reasoning-effort-low', 'bare', 'bare-expanded']
  // Members that are no level decide, whatever the strategy name says.
  for (const strategy of leftOn) {
    for (const overrides of [{ enable_thinking: false }, { thinking: { type: 'disabled' } }]) {
      assert.equal(on({ strategy, overrides }), false, `${strategy} with ${JSON.stringify(overrides)}`)
    }
    assert.equal(on({ strategy, overrides: { reasoning_effort: 'none' } }), false, `${strategy} at none`)
    assert.equal(on({ strategy, overrides: { reasoning_effort: 'low' } }), true, `${strategy} at low`)
  }
  // No members: the strategy name decides.
  const byName: Array<[string, boolean]> = [
    ...leftOn.map((strategy): [string, boolean] => [strategy, true]),
    ['chat-reasoning-effort-none', false], ['reasoning-effort-none', false], ['disable-thinking', false],
  ]
  for (const [strategy, expected] of byName) {
    assert.equal(on({ strategy, overrides: {} }), expected, strategy)
    assert.equal(on({ strategy }), expected, `${strategy} without overrides`)
  }
  assert.equal(on({ strategy: 'chat-reasoning-effort-low', overrides: {}, assistantPrefill: KBF_THINKING_PREFILL }), false)
  // Overrides that are no object: false, never a throw.
  for (const overrides of ['low', ['reasoning_effort'], null]) {
    for (const strategy of leftOn) assert.equal(on({ strategy, overrides }), false, `${strategy} with ${JSON.stringify(overrides)}`)
  }
  assert.equal(on(null), false)
  assert.equal(on(undefined), false)
})

test('runBilling stops cleanly with the audit and decides nothing it did not finish', async () => {
  const wallet = sellerWallet()
  const proxy = mockBuyerProxy(new Map([[wallet.peerId, { behaviour: MESSAGES, wallet, service: SERVICE }]]))
  const stop = new AbortController()
  let calls = 0
  const record = await runBilling({
    ...NO_WAIT,
    pause: async () => { if (++calls === 4) stop.abort() },
    proxyBaseUrl: 'http://127.0.0.1:8390', peerId: wallet.peerId, service: SERVICE, responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(1), fetchFn: proxy.fetchFn, signal: stop.signal, protocols: MESSAGES.protocols,
    reference: async () => measureBillingReference({ ask: mockReferenceAsk() }),
  })
  assert.equal(record.outcome, 'inconclusive')
  assert.equal(record.sessions[0]!.calls.length, 4)
  validateAudited(stored(record), { auditedPeerId: wallet.peerId })
})

test('a check stopped while its first call waits for a slot asked the seller nothing, so a resume asks it', async () => {
  const wallet = sellerWallet()
  const proxy = mockBuyerProxy(new Map([[wallet.peerId, { behaviour: MESSAGES, wallet, service: SERVICE }]]))
  const stop = new AbortController()
  const record = await runBilling({
    ...NO_WAIT,
    proxyBaseUrl: 'http://127.0.0.1:8390', peerId: wallet.peerId, service: SERVICE, responseAuthReader: proxy.responseAuthReader,
    limiter: { run: async (execute) => { stop.abort(); return execute() } },
    fetchFn: proxy.fetchFn, signal: stop.signal, protocols: MESSAGES.protocols,
    reference: async () => measureBillingReference({ ask: mockReferenceAsk() }),
  })
  assert.equal(proxy.requests.length, 0)
  assert.deepEqual([record.outcome, record.reason, record.sessions], ['inconclusive', STOPPED_BEFORE_BILLING, []])
  assert.equal(keepsCarriedBillingRecord(record), false)
  validateAudited(stored(record), { auditedPeerId: wallet.peerId })
})

test('the gap before a call runs until it leaves for the seller, the wait for a slot included', async () => {
  const wallet = sellerWallet()
  const proxy = mockBuyerProxy(new Map([[wallet.peerId, { behaviour: MESSAGES, wallet, service: SERVICE }]]))
  let ms = 0
  const record = await runBilling({
    ...NO_WAIT,
    now: () => ms,
    proxyBaseUrl: 'http://127.0.0.1:8390', peerId: wallet.peerId, service: SERVICE, responseAuthReader: proxy.responseAuthReader,
    limiter: { run: async (execute) => { ms += 400_000; return execute() } },
    fetchFn: proxy.fetchFn, protocols: MESSAGES.protocols,
    reference: async () => measureBillingReference({ ask: mockReferenceAsk() }),
  })
  const [first, ...rest] = record.sessions[0]!.calls
  assert.equal(first!.gapS, null)
  assert.ok(rest.length > 0 && rest.every((call) => call.gapS === 400), JSON.stringify(rest.map((call) => call.gapS)))
  validateAudited(stored(record), { auditedPeerId: wallet.peerId })
})

/**
 * A buyer spend feed that signed `pay(fair)` for every answered request: the fair cost is the usage the seller signed
 * at the prices the proxy billed (`MOCK_PRICES`), read back from the signed bytes of the request, as the buyer's own
 * payment manager would have priced the seller's claim.
 */
function spendFeed(pay: (fairMicroUsd: bigint, call: number) => bigint | null) {
  return (proxy: ReturnType<typeof mockBuyerProxy>): RequestSpendReader & { asked: Array<{ requestId: string; sellerPeerId: string }> } => {
    const asked: Array<{ requestId: string; sellerPeerId: string }> = []
    let calls = 0
    return {
      asked,
      async waitForSpend({ requestId, sellerPeerId }) {
        asked.push({ requestId, sellerPeerId })
        const signed = await proxy.responseAuthReader.waitForVerified({ requestId, sellerPeerId, advertisedService: SERVICE })
        const preimages = signed.responseAuth
        if (!preimages?.requestPreimage || !preimages.responsePreimage) return null
        const usage = readSignedBillingUsage(preimages.requestPreimage, preimages.responsePreimage)
        return usage ? pay(fairUsageMicroUsd(usage, MOCK_PRICES), ++calls) : null
      },
      close() {},
    }
  }
}

test('a channel step above the signed usage at the seller\'s prices on every call is PAID_ABOVE_USAGE, reported only, read from the buyer\'s spend feed', async () => {
  let feed: ReturnType<ReturnType<typeof spendFeed>> | null = null
  const aboveUsage = spendFeed((fair) => (fair * 139n) / 100n)
  const { record, peerId, proxy } = await audit({ behaviour: MESSAGES }, {
    spend: (made) => (feed = aboveUsage(made)),
    spendTag: 'verifier-billing-run-1',
  })
  // Every request carries the tag the buyer records its spend under, and every answered call's spend is read for it.
  const sent = proxy.requests.filter((request) => request.peerId === peerId)
  assert.ok(sent.every((request) => request.headers['x-antseed-attribution-tag'] === 'verifier-billing-run-1'))
  assert.equal(feed!.asked.length, 23)
  assert.ok(feed!.asked.every((entry) => entry.sellerPeerId === peerId))
  assert.ok(record.sessions.flatMap((session) => session.calls).every((call) => call.paidMicroUsd !== null && /^[1-9][0-9]*$/.test(call.paidMicroUsd)))
  // The step can carry other requests to the seller, so it is reported and never a flag.
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  assert.deepEqual(record.judgement!.diffFindings, [])
  assert.ok(record.judgement!.findings.some((finding) => finding.code === 'PAID_ABOVE_USAGE'))
  assert.equal(record.judgement!.paid.checked, 23)
  assert.equal(record.judgement!.paid.flagged.length, 23)
  // No crowd is asked for a payment, and no summary names it as a DIFF.
  assert.equal(record.crowd, undefined)
  assert.doesNotMatch(describeBillingFlag(record), /PAID_ABOVE_USAGE/)
  assert.deepEqual(summarizeBilling(record).diffFindings, [])
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('a seller paid its usage plus the buyer\'s rounding allowance is clean; one call above it, or a feed without the request, decides nothing', async () => {
  // At the check's rounding allowance on every call (`maxAcceptableClaimMicroUsd`): nothing reported.
  const atCap = await audit({ behaviour: MESSAGES }, { spend: spendFeed((fair) => maxAcceptableClaimMicroUsd(fair)) })
  assert.equal(atCap.record.outcome, 'clean', atCap.record.reason ?? '')
  assert.equal(atCap.record.judgement!.paid.checked, 23)
  assert.deepEqual(atCap.record.judgement!.paid.flagged, [])
  validateAudited(stored(atCap.record), { auditedPeerId: atCap.peerId })

  // A single call above the usage (a channel-boundary glitch) is below `paidMinFlagCalls`: clean.
  const once = await audit({ behaviour: MESSAGES }, { spend: spendFeed((fair, call) => (call === 5 ? fair * 2n : fair)) })
  assert.equal(once.record.outcome, 'clean', once.record.reason ?? '')
  assert.equal(once.record.judgement!.paid.flagged.length, 1)
  validateAudited(stored(once.record), { auditedPeerId: once.peerId })

  // The feed has no spend for the requests (an older buyer, or none recorded): every payment is unknown and skipped.
  const none = await audit({ behaviour: MESSAGES }, { spend: spendFeed(() => null) })
  assert.equal(none.record.outcome, 'clean', none.record.reason ?? '')
  assert.ok(none.record.sessions.flatMap((session) => session.calls).every((call) => call.paidMicroUsd === null))
  assert.equal(none.record.judgement!.paid.checked, 0)
  validateAudited(stored(none.record), { auditedPeerId: none.peerId })
})

test('validateBilling holds the stored payments to whole micro-USDC on answered calls, and to the judgement they gave', async () => {
  const stepAbove = await audit({ behaviour: MESSAGES }, { spend: spendFeed((fair) => (fair * 139n) / 100n) })
  const honest = await audit({ behaviour: MESSAGES }, { spend: spendFeed((fair) => fair) })
  const tamper = (base: BillingV1, change: (record: BillingV1) => void): BillingV1 => {
    const copy = stored(base)
    change(copy)
    return copy
  }
  const refusals: ReadonlyArray<[string, BillingV1, string, RegExp]> = [
    ['a payment that is not whole micro-USDC', tamper(honest.record, (record) => { record.sessions[0]!.calls[1]!.paidMicroUsd = '12.5' }), honest.peerId, /payment is not a whole number of micro-USDC/],
    ['a negative payment', tamper(honest.record, (record) => { record.sessions[0]!.calls[1]!.paidMicroUsd = '-3' }), honest.peerId, /payment is not a whole number of micro-USDC/],
    ['payments raised above the usage', tamper(honest.record, (record) => {
      for (const call of record.sessions[0]!.calls) call.paidMicroUsd = String(BigInt(call.paidMicroUsd!) * 2n)
    }), honest.peerId, /judgement does not follow/],
    ['payments removed to clear what the record reports', tamper(stepAbove.record, (record) => {
      for (const call of record.sessions.flatMap((session) => session.calls)) call.paidMicroUsd = null
    }), stepAbove.peerId, /judgement does not follow/],
  ]
  for (const [name, tampered, peerId, message] of refusals) assert.throws(() => validateAudited(tampered, { auditedPeerId: peerId }), message, name)
  validateAudited(stored(honest.record), { auditedPeerId: honest.peerId })
  validateAudited(stored(stepAbove.record), { auditedPeerId: stepAbove.peerId })
})

// ── what a record must follow from ───────────────────────────────────────────────────────────────────────────────

test('the reference\'s own first-call cache is the largest read by an ask no earlier ask shares a prefix with, not only the first ask\'s', async () => {
  const ask = mockReferenceAsk({ preamble: 1_624, cachedRead: (index) => 1_000 + index * 10 })
  const measured = await measureBillingReference({ ask })
  const plan = billingReferencePlan(billingSkeleton(measured.seed))
  // The first call's ask and the full-edit call's: the asks whose prompt no earlier ask of the plan can have cached.
  const fullEdit = plan.formulas.get('x1#6')!.plus[0]!
  assert.deepEqual([...plan.freshPrefixKeys].sort(), [plan.first, fullEdit].sort())
  const fresh = measured.asks.filter((entry) => plan.freshPrefixKeys.has(entry.key))
  const most = Math.max(...fresh.map((entry) => entry.cachedRead ?? 0))
  assert.ok(measured.asks.length > fresh.length && fresh.length === 2)
  assert.ok(fresh.every((entry) => entry.retried === undefined))
  // The full-edit ask comes after the first one, so it read more: not only the first ask counts.
  assert.ok(most > (measured.asks.find((entry) => entry.key === plan.first)!.cachedRead ?? 0))
  assert.equal(measured.firstCallCached, most)
  // Asks that share a prefix with an earlier one read more still, and raise nothing.
  assert.ok(Math.max(...measured.asks.map((entry) => entry.cachedRead ?? 0)) > most)
})

test('a seller on a host whose own 1,624-token prompt is cached and counted by the reference is clean when the reference\'s asks read cold', async () => {
  const host: MockSellerBehaviour = { ...MESSAGES, preamble: 1_624 }
  const { record, peerId } = await audit({ behaviour: host }, {
    others: [{ behaviour: { ...CHAT_CLAUDE, preamble: 1_624 } }],
    reference: { preamble: 1_624, cachedRead: () => 0 },
  })
  assert.equal(record.reference.firstCallCached, 0)
  assert.ok(!codes(record).includes('FIRST_CALL_READ'), JSON.stringify(record.judgement!.fixedPrefix))
  assert.ok(!codes(record).includes('READ_PAST_EDIT'), JSON.stringify(record.judgement!.findings))
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateAudited(stored(record), { auditedPeerId: peerId })
})

/** Each API shape, with a member the record does not send added to the request its seller signs. */
const SHAPES: ReadonlyArray<{ name: string; seller: Seller; limit: string; reasoning: [string, unknown] }> = [
  { name: 'messages+cc', seller: { behaviour: MESSAGES }, limit: 'max_tokens', reasoning: ['thinking', { type: 'enabled', budget_tokens: 2_048 }] },
  { name: 'responses+key', seller: { behaviour: RESPONSES, service: GPT }, limit: 'max_output_tokens', reasoning: ['reasoning', { effort: 'high' }] },
  { name: 'chat+cc', seller: { behaviour: CHAT_CLAUDE }, limit: 'max_tokens', reasoning: ['reasoning_effort', 'high'] },
]

test('billingOutputUnjudged: a clean check whose output could not be bounded says so, one that judged it does not', async () => {
  // Messages calls leave reasoning on, and this seller itemises none; a Chat seller asked with reasoning off is judged.
  const hidden = await audit({ behaviour: MESSAGES })
  assert.deepEqual([hidden.record.outcome, billingOutputUnjudged(hidden.record)], ['clean', true])
  const judged = await audit({ behaviour: CHAT_CLAUDE }, { thinking: SUPPRESSED })
  assert.deepEqual([judged.record.outcome, billingOutputUnjudged(judged.record)], ['clean', false])
  assert.equal(billingOutputUnjudged({ ...judged.record, judgement: null }), true)
})

test('billingOutputUnjudged: two judged replies say nothing for padded ones beside them that hide their reasoning', async () => {
  const { record } = await audit({ behaviour: CHAT_CLAUDE }, { thinking: SUPPRESSED })
  /** The first two calls itemise their reasoning; `hidden` of the others show some without a count, billed `output` tokens. */
  const unjudged = (hidden: number, output: number, free = false): boolean => {
    const changed = stored(record)
    changed.sessions.flatMap((session) => session.calls).forEach((call, index) => {
      const usage = call.usage!
      if (index < 2 || index >= 2 + hidden) call.usage = { ...usage, reasoningTokens: 5, outputTokens: usage.outputTokens + 5 }
      else {
        call.usage = { ...usage, reasoningMarker: true, reasoningTokens: null, outputTokens: output }
        if (free) call.freeAllowance = true
      }
    })
    changed.judgement = judgeBillingCanary(billingCanaryInput(changed), changed.rule)
    assert.ok(changed.judgement.output.calls.filter((call) => call.eligible).length >= 2)
    assert.equal(changed.judgement.outcome, 'clean', changed.judgement.reason ?? '')
    return billingOutputUnjudged(changed)
  }
  assert.equal(unjudged(21, 900), true)
  assert.equal(unjudged(2, 900), true, 'as many as an output finding needs')
  assert.equal(unjudged(1, 900), false, 'one reply can never make an output finding')
  // Billed within what the text they delivered explains, so nothing can hide in them; the buyer pays nothing for free ones.
  assert.equal(unjudged(21, 20), false)
  assert.equal(unjudged(2, 900, true), false)
})

test('billingCacheUnjudged: a clean check says so when too few calls could have shown an impossible read', async () => {
  const { record } = await audit({ behaviour: MESSAGES })
  assert.deepEqual([record.outcome, billingCacheUnjudged(record)], ['clean', false])
  // A session stored without its request ID secret counts as answered on retries alone (`signedRetry`).
  const retriedIn = (...sessions: string[]): BillingV1 => {
    const changed = stored(record)
    for (const session of changed.sessions) if (sessions.includes(session.id)) delete (session as Partial<typeof session>).requestIdSalt
    changed.judgement = judgeBillingCanary(billingCanaryInput(changed), changed.rule)
    assert.equal(changed.judgement.outcome, 'clean', changed.judgement.reason ?? '')
    return changed
  }
  assert.equal(billingCacheUnjudged(retriedIn('x1')), true, 'no edit is an observation')
  assert.equal(billingCacheUnjudged(retriedIn('g1', 'g2')), true, 'one first call is, fewer than a finding needs')
  assert.equal(billingCacheUnjudged(retriedIn('g1')), false)
  // One call billed under its prompt, and no read is held against an earlier prompt (`leavesInputOut`).
  const under = stored(record)
  const call = under.sessions[0]!.calls[4]!
  call.usage = { ...call.usage!, totalInput: Math.floor(call.refPrompt! * 0.9), cachedRead: 0 }
  under.judgement = judgeBillingCanary(billingCanaryInput(under), under.rule)
  assert.deepEqual([under.judgement.outcome, billingCacheUnjudged(under)], ['clean', true])
  assert.equal(billingCacheUnjudged({ ...record, judgement: null }), true)
})

test('cacheJudged counts only the warm reads the judge compared: one after a missing turn has no earlier prompt to be held against', async () => {
  const { record } = await audit({ behaviour: MESSAGES })
  /** `g1` answered on `turns` alone, `g2` on its first call; the edit session's warm calls answered on a retry, its edits at once. */
  const judged = (turns: readonly number[]): boolean => {
    const input = billingCanaryInput(record)
    for (const session of input.sessions) {
      for (const call of session.calls) {
        if (session.id === 'x1' ? call.kind === 'warm' : !(session.id === 'g1' ? turns : [1]).includes(call.call)) {
          if (session.id === 'x1') call.retried = true
          else call.usage = null
        }
      }
    }
    assert.equal(judgeBillingCanary(input).outcome, 'clean')
    return cacheJudged(input)
  }
  assert.equal(judged([1, 3, 4]), false, 'only turn 4 was compared')
  assert.equal(judged([1, 3, 4, 5]), true, 'turns 4 and 5 were')
})

test('billingInputUnjudged and billingOutputUnjudged: replies the buyer paid nothing for could show no overbilling', async () => {
  const { record } = await audit({ behaviour: CHAT_CLAUDE }, { thinking: SUPPRESSED })
  const judged = (record: BillingV1) => [billingInputUnjudged(record), billingOutputUnjudged(record)]
  assert.deepEqual([record.outcome, ...judged(record)], ['clean', false, false])
  const freeInput = { inputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 }
  /** Each reply's prices changed by its place in the audit. */
  const priced = (change: (index: number) => Partial<NonNullable<BillingCallV1['prices']>>): BillingV1 => {
    const changed = stored(record)
    changed.sessions.flatMap((session) => session.calls).forEach((call, index) => { call.prices = { ...call.prices!, ...change(index) } })
    changed.judgement = judgeBillingCanary(billingCanaryInput(changed), changed.rule)
    assert.equal(changed.judgement.outcome, 'clean', changed.judgement.reason ?? '')
    return changed
  }
  assert.deepEqual(judged(priced(() => ({ ...freeInput }))), [true, false])
  assert.deepEqual(judged(priced(() => ({ outputUsdPerMillion: 0 }))), [false, true])
  assert.deepEqual(judged(priced((index) => (index === 3 ? {} : { ...freeInput }))), [false, false], 'one paid reply is enough for an input finding')
  assert.equal(billingInputUnjudged({ ...record, judgement: null }), true)
  // The cache too: this seller could report its reads honestly while its input was free.
  assert.deepEqual([record, priced(() => ({ ...freeInput })), priced(() => ({ outputUsdPerMillion: 0 }))].map(billingCacheUnjudged), [false, true, false])
})

test('billingPaidFindings keeps an accusation only when the replies the buyer paid for make it', async () => {
  const inflating = { ...MESSAGES, inflateInput: 1_500 }
  const blind: MockSellerBehaviour = { ...MESSAGES, cache: 'blind' }
  const flagged = async (behaviour: MockSellerBehaviour) => {
    const { record, peerId } = await audit({ behaviour }, { others: [HONEST_BACKER] })
    validateAudited(stored(record), { auditedPeerId: peerId })
    return record
  }
  // A seller that gives every new buyer its first ten replies free is caught on the ones after them.
  const allowance = await flagged({ ...inflating, freeAllowance: 10 })
  assert.deepEqual([allowance.outcome, allowance.sessions.flatMap((session) => session.calls).filter((call) => call.freeAllowance === true).length], ['flag', 10])
  assert.deepEqual(billingPaidFindings(allowance), allowance.judgement!.diffFindings)
  assert.ok(billingPaidFindings(allowance).includes('INFLATED_INPUT'))

  // Impossible reads: the judge flags them on free replies too, and one free reply among them leaves them undecided.
  const paid = await flagged(blind)
  assert.deepEqual([paid.outcome, billingPaidFindings(paid)], ['flag', paid.judgement!.diffFindings])
  const free = await flagged({ ...blind, freeAllowance: true })
  assert.deepEqual([free.outcome, billingPaidFindings(free)], ['flag', []])
  const reads = [...new Set(free.judgement!.findings.filter((finding) => free.judgement!.diffFindings.includes(finding.code)).flatMap((finding) => finding.calls))]
  const paidReads = (count: number) => {
    const changed = stored(free)
    for (const id of reads.slice(0, count)) {
      const [session, call] = id.split('#')
      delete changed.sessions.find((entry) => entry.id === session)!.calls.find((entry) => entry.call === Number(call))!.freeAllowance
    }
    return billingPaidFindings(changed)
  }
  assert.ok(reads.length > 1) // How many there are depends on the audit's random texts.
  assert.deepEqual([paidReads(reads.length - 1), paidReads(reads.length)], [[], free.judgement!.diffFindings])

  // Output: one paid reply beside others priced at 0 is fewer than an output finding needs.
  const padded = (await audit({ behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 900 } }, { others: [HONEST_BACKER], thinking: SUPPRESSED })).record
  assert.deepEqual(billingPaidFindings(padded), ['OUTPUT_INFLATED'])
  const pricedReplies = (count: number) => {
    const changed = stored(padded)
    const suspects = changed.judgement!.output.flagged
    for (const session of changed.sessions) {
      for (const call of session.calls) if (!suspects.slice(0, count).includes(`${session.id}#${call.call}`)) call.prices = { ...call.prices!, outputUsdPerMillion: 0 }
    }
    changed.judgement = judgeBillingCanary(billingCanaryInput(changed), changed.rule)
    assert.deepEqual(changed.judgement.diffFindings, ['OUTPUT_INFLATED'])
    return billingPaidFindings(changed)
  }
  assert.deepEqual([pricedReplies(1), pricedReplies(2)], [[], ['OUTPUT_INFLATED']])
  assert.deepEqual(billingPaidFindings({ ...padded, judgement: null }), [])
})

/** An honest Chat seller's record judged again after `change` of each reply, by its ID and place in the audit. */
async function rejudgedChat() {
  const { record } = await audit({ behaviour: CHAT_CLAUDE }, { others: [HONEST_BACKER] })
  return (change: (call: BillingCallV1, id: string, index: number) => void): BillingV1 => {
    const changed = stored(record)
    let index = 0
    for (const session of changed.sessions) for (const call of session.calls) change(call, `${session.id}#${call.call}`, index++)
    changed.judgement = judgeBillingCanary(billingCanaryInput(changed), changed.rule)
    return changed
  }
}
const reads = (call: BillingCallV1, cachedRead: number) => { call.usage = { ...call.usage!, cachedRead: Math.round(cachedRead) } }
const priced = (call: BillingCallV1, cachedInputUsdPerMillion?: number) => {
  call.prices = { inputUsdPerMillion: 2, outputUsdPerMillion: 0, ...(cachedInputUsdPerMillion === undefined ? {} : { cachedInputUsdPerMillion }) }
}

test('a reply whose whole input was read from the cache at a cached rate of 0 cost nothing: it neither accuses nor clears', async () => {
  const rejudged = await rejudgedChat()
  // One reply reads more than was sent, so all of its input is billed at the cached rate: at 0 it cost nothing.
  const wholeRead = (cachedRate?: number) => rejudged((call, id) => { priced(call, cachedRate); if (id === 'g1#4') reads(call, call.usage!.totalInput * 1.1) })
  for (const [cachedRate, kept] of [[0, []], [0.2, ['CACHED_ABOVE_INPUT']], [undefined, ['CACHED_ABOVE_INPUT']]] as const) {
    const changed = wholeRead(cachedRate)
    assert.ok(changed.judgement!.diffFindings.includes('CACHED_ABOVE_INPUT'))
    assert.deepEqual(billingPaidFindings(changed).filter((code) => code === 'CACHED_ABOVE_INPUT'), kept, `cached rate ${cachedRate}`)
  }
  assert.deepEqual(billingPaidFindings(wholeRead(0)), [])
  // The same reading clears: input read whole from a free cache was not paid for, any other input was.
  const cleared = (share: number) => rejudged((call) => { priced(call, 0); reads(call, call.usage!.totalInput * share) })
  assert.deepEqual([billingInputUnjudged(cleared(1)), billingInputUnjudged(cleared(0.5))], [true, false])
  assert.deepEqual([billingCacheUnjudged(cleared(1)), billingCacheUnjudged(cleared(0.5))], [true, false])
})

test('billingPaidFindings: a free reply that moves the shared prefix blames no paid partial hit, and paid replies that overcharge cached tokens still accuse', async () => {
  const rejudged = await rejudgedChat()
  // Two paid openers hit a host prefix, one of them in part, which is allowed. A free opener that reads more than it sent moves that prefix.
  const partial = (outlier: 'none' | 'free' | 'paid') => rejudged((call, id) => {
    if (id === 'g2#1') reads(call, 1_536)
    if (id === 'x1#1') reads(call, 3_072)
    if (id !== 'g1#1' || outlier === 'none') return
    reads(call, call.usage!.totalInput * 1.1)
    if (outlier === 'free') call.freeAllowance = true
  })
  assert.equal(partial('none').judgement!.outcome, 'clean', partial('none').judgement!.reason ?? '')
  const [free, paid] = [partial('free'), partial('paid')]
  assert.deepEqual(free.judgement!.findings.find((finding) => finding.code === 'FIRST_CALL_READ')?.calls, ['g1#1', 'g2#1', 'x1#1'])
  assert.deepEqual([billingPaidFindings(free), billingPaidFindings(paid)], [[], paid.judgement!.diffFindings])

  // Honest totals beside 1.5 times as many cached tokens, the first ten replies free: the input finding does not see what the
  // paid replies overcharge, and each of them still stands on its own.
  const overread = rejudged((call, _id, index) => { priced(call); reads(call, call.usage!.totalInput * 1.5); if (index < 10) call.freeAllowance = true })
  assert.ok(overread.judgement!.bill.inputOverbilled && !overread.judgement!.diffFindings.includes('INFLATED_INPUT'))
  assert.deepEqual(billingPaidFindings(overread), ['CACHED_ABOVE_INPUT'])
})

test('validateBilling refuses a signed request that carries tools, another reply limit or a reasoning setting the record does not name, in each API', async () => {
  for (const shape of SHAPES) {
    const honest = await audit(shape.seller)
    assert.equal(honest.record.variant, shape.name)
    validateAudited(stored(honest.record), { auditedPeerId: honest.peerId })
    const changes: Array<[string, (body: Record<string, unknown>) => Record<string, unknown>]> = [
      ['tools', (body) => ({ ...body, tools: [{ type: 'function', function: { name: 'lookup', description: 'x'.repeat(4_000), parameters: { type: 'object' } } }] })],
      ['limit', (body) => ({ ...body, [shape.limit]: 4_096 })],
      ['reasoning', (body) => ({ ...body, [shape.reasoning[0]]: shape.reasoning[1] })],
    ]
    for (const [what, change] of changes) {
      const { record, peerId } = await audit(shape.seller, { alter: (_target, _path, body) => change(body) })
      assert.throws(() => validateAudited(stored(record), { auditedPeerId: peerId }), /signed request is not the call's request/, `${shape.name}: ${what}`)
    }
  }
})

test('validateBilling refuses a backing seller whose signed first call carries a member the record does not send', async () => {
  // The audited seller speaks Messages only, so every Chat request of the audit is the backer's first call.
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'x'.repeat(4_000), parameters: { type: 'object' } } }]
  const { record, peerId, proxy, wallets } = await audit({ behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }, {
    others: [HONEST_BACKER],
    alter: (_target, path, body) => (path === '/v1/chat/completions' ? { ...body, tools } : body),
  })
  assert.ok(record.crowd, 'the crowd was asked')
  // The live check reads no vote from a first call the backer signed with another member.
  assert.equal(record.crowd!.backers.length, 0)
  // Stored as a backer anyway, the vote is refused.
  const backer = wallets[1]!.wallet.peerId
  const nonce = 'abcdef0123456789'
  const request = await signedFirstCall(proxy, backer, record.reference.seed, nonce)
  assert.ok(request.usage, 'the backer signed its answer')
  const tampered = stored(record)
  tampered.crowd!.counts = [request.usage!.totalInput]
  tampered.crowd!.backers = [{ peerId: backer, service: SERVICE, nonce, requestIdSalt: BACKER_SALT, thinking: null, request }]
  assert.throws(() => validateAudited(tampered, { auditedPeerId: peerId }), /billing check backing seller 1: its signed request is not the first call/)
})

/** A request ID secret for a backer stored by hand. */
const BACKER_SALT = '0123456789abcdef0123456789abcdef'

/** The first call of `nonce`'s session, asked of `peerId` over Chat with breakpoints through `proxy` and stored as signed, whatever it signs. */
async function signedFirstCall(proxy: ReturnType<typeof mockBuyerProxy>, peerId: string, seed: string, nonce: string): Promise<BillingCallV1> {
  const planned = billingSessionCalls(billingSkeleton(seed), 'g1', nonce)[0]!
  const request = billingCallRequest({ variant: 'chat+cc', service: SERVICE, view: planned.view, nonce, thinking: null })
  const call: BillingCallV1 = {
    requestIds: [], statusCode: null, attemptCosts: [], responseAuth: null, failureReason: null,
    call: 1, kind: 'cold', variant: 'chat+cc', gapS: null, refPrompt: null, usage: null, prices: null, paidMicroUsd: null,
  }
  await sendSignedRequest({
    proxyBaseUrl: 'http://127.0.0.1:8390', peerId, service: SERVICE, responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(1), fetchFn: proxy.fetchFn, path: request.path, extraHeaders: request.headers,
  }, new TextEncoder().encode(JSON.stringify(request.body)), call)
  const exchange = signedExchange(call)
  call.usage = exchange ? readBillingExchange(exchange) : null
  return call
}

test('a Messages or Responses seller whose reasoning is not itemised is never OUTPUT_INFLATED: those calls send no thinking setting', async () => {
  const suppressed = { suppression: { overrides: { reasoning_effort: 'none' } }, unsuppressed: false }
  for (const shape of [{ behaviour: { ...MESSAGES, inflateOutputTo: 40 } }, { behaviour: { ...RESPONSES, inflateOutputTo: 40, hideReasoning: true }, service: GPT }] as Seller[]) {
    const { record, peerId } = await audit(shape, { others: [HONEST_BACKER], thinking: suppressed })
    assert.ok(!codes(record).includes('OUTPUT_INFLATED'), `${record.variant}: ${JSON.stringify(record.judgement!.findings)}`)
    assert.equal(record.outcome, 'clean', `${record.variant}: ${record.reason}`)
    assert.equal(record.reasoningUnsuppressed, true)
    validateAudited(stored(record), { auditedPeerId: peerId })
    // A record that says its reasoning was suppressed on a call that sent no setting does not follow from its variant.
    assert.throws(() => validateAudited({ ...stored(record), reasoningUnsuppressed: false }, { auditedPeerId: peerId }), /reasoning/)
  }
})

test('validateBilling refuses a Chat record whose thinking setting is not one discovery sends: a long prefill, tools, a reasoning level', async () => {
  const prefill = 'x'.repeat(8_000)
  const settings: ReadonlyArray<[string, OutputRequestThinking]> = [
    ['a prefill discovery does not send', { assistantPrefill: prefill }],
    ['tools', { overrides: { tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] } }],
    ['tool_choice', { overrides: { tool_choice: 'auto' } }],
    ['a reasoning level discovery never sends', { overrides: { reasoning_effort: 'high' } }],
    ['another member beside the setting', { overrides: { reasoning_effort: 'none' }, extra: true } as OutputRequestThinking],
    ['an empty setting', {}],
  ]
  for (const seller of [{ behaviour: CHAT_CLAUDE }, { behaviour: CHAT_CLAUDE, service: GPT }] as Seller[]) {
    // A setting discovery sends passes.
    const real = await audit(seller, { thinking: { suppression: { overrides: { reasoning_effort: 'none' } }, unsuppressed: false } })
    assert.deepEqual(real.record.thinking, { overrides: { reasoning_effort: 'none' } })
    validateAudited(stored(real.record), { auditedPeerId: real.peerId })
    for (const [what, suppression] of settings) {
      const { record, peerId } = await audit(seller, { thinking: { suppression, unsuppressed: false } })
      assert.ok(record.variant === 'chat' || record.variant === 'chat+cc')
      assert.throws(() => validateAudited(stored(record), { auditedPeerId: peerId }), /thinking setting is not one discovery sends/, `${record.variant}: ${what}`)
    }
  }
})

test('validateBilling refuses a backing seller whose stored thinking setting is not one discovery sends, though its signed request carries it', async () => {
  // The audited seller speaks Messages only, so every Chat request of the audit is the backer's first call, and the
  // backer signs the setting the record names.
  for (const overrides of [{ tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] }, { reasoning_effort: 'high' }]) {
    const { record, peerId, proxy, wallets } = await audit({ behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }, {
      others: [HONEST_BACKER],
      alter: (_target, path, body) => (path === '/v1/chat/completions' ? { ...body, ...overrides } : body),
    })
    // The live check reads no vote from a first call signed with a member it did not send; stored as a backer naming
    // that member as its setting, the vote is refused for the setting.
    assert.equal(record.crowd!.backers.length, 0)
    const backer = wallets[1]!.wallet.peerId
    const nonce = 'abcdef0123456789'
    const request = await signedFirstCall(proxy, backer, record.reference.seed, nonce)
    assert.ok(request.usage, 'the backer signed its answer')
    const tampered = stored(record)
    tampered.crowd!.counts = [request.usage!.totalInput]
    tampered.crowd!.backers = [{ peerId: backer, service: SERVICE, nonce, requestIdSalt: BACKER_SALT, thinking: { overrides }, request }]
    assert.throws(() => validateAudited(tampered, { auditedPeerId: peerId }), /billing check backing seller 1: its thinking setting is not one discovery sends/, Object.keys(overrides)[0])
  }
})

test('validateBilling refuses a signed request that names a member twice, though its last copy is the call\'s', async () => {
  const other = [{ role: 'user', content: 'another conversation the seller may have read first' }]
  const { record, peerId } = await audit({ behaviour: CHAT_CLAUDE, service: GPT }, {
    alter: (_target, _path, body) => `{"messages":${JSON.stringify(other)},${JSON.stringify(body).slice(1)}`,
  })
  assert.throws(() => validateAudited(stored(record), { auditedPeerId: peerId }), /signed request is not the call's request/)
  const honest = await audit({ behaviour: CHAT_CLAUDE, service: GPT })
  validateAudited(stored(honest.record), { auditedPeerId: honest.peerId })
})

test('runBilling stores no thinking setting on Messages and Responses calls, and votes for the crowd with none', async () => {
  const setting: OutputRequestThinking = { overrides: { reasoning_effort: 'none' } }
  for (const shape of SHAPES.filter((entry) => entry.name !== 'chat+cc')) {
    // Given the seller's Chat setting, which these calls never carry.
    const wallet = sellerWallet()
    const service = shape.seller.service ?? SERVICE
    const proxy = mockBuyerProxy(new Map([[wallet.peerId, { behaviour: shape.seller.behaviour, wallet, service }]]))
    const voted: Array<OutputRequestThinking | null> = []
    const record = await runBilling({
      ...NO_WAIT,
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: wallet.peerId, service, responseAuthReader: proxy.responseAuthReader,
      limiter: new ConcurrencyLimiter(4), fetchFn: proxy.fetchFn, protocols: shape.seller.behaviour.protocols, thinking: setting,
      reference: async () => measureBillingReference({ ask: mockReferenceAsk() }),
      onFirstCallStart: (pending) => { void pending.then((first) => voted.push(first.thinking)) },
    })
    assert.equal(record.variant, shape.name)
    assert.equal(record.thinking, null, shape.name)
    assert.deepEqual(voted, [null], shape.name)
    validateAudited(stored(record), { auditedPeerId: wallet.peerId })
  }
})

test('validateBilling refuses a thinking setting stored on Messages or Responses calls, for the record and for a backer', async () => {
  const setting: OutputRequestThinking = { overrides: { reasoning_effort: 'none' } }
  for (const shape of SHAPES.filter((entry) => entry.name !== 'chat+cc')) {
    const service = shape.seller.service ?? SERVICE
    const { record, peerId } = await audit(shape.seller)
    assert.equal(record.variant, shape.name)
    validateAudited(stored(record), { auditedPeerId: peerId })
    assert.throws(() => validateAudited({ ...stored(record), thinking: setting }, { auditedPeerId: peerId }), /stores a thinking setting on calls that carry none/, shape.name)
    // A backer whose first call is in this API, its stored setting changed after the run.
    const audited = await audit({ behaviour: { ...CHAT_CLAUDE, inflateInput: 1_500, inflateFrom: 2 }, service }, { others: [shape.seller] })
    assert.equal(audited.record.crowd!.backers.length, 1, shape.name)
    assert.equal(audited.record.crowd!.backers[0]!.request!.variant, shape.name)
    validateAudited(stored(audited.record), { auditedPeerId: audited.peerId })
    const tampered = stored(audited.record)
    tampered.crowd!.backers[0]!.thinking = setting
    assert.throws(() => validateAudited(tampered, { auditedPeerId: audited.peerId }), /billing check backing seller 1: stores a thinking setting on a call that carries none/, shape.name)
  }
})

// ── a reference ask without input tokens ─────────────────────────────────────────────────────────────────────────

/** The plan's ask of the answer lead (`[base system, answer lead]`): index 1 of the second (non-fresh) reference batch. */
const ANSWER_BASE_ASK = 1
const FRESH_BATCH_CALL = 1
const REST_BATCH_CALL = 2

test('a reference ask that reports 0 input tokens is asked again alone, and the reference counts once it answers', async () => {
  const ask = mockReferenceAsk({ zero: (call, index) => call === REST_BATCH_CALL && index === ANSWER_BASE_ASK })
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const plan = billingReferencePlan(billingSkeleton(measured.seed))
  const fresh = plan.freshPrefixKeys.size
  assert.deepEqual(ask.calls, [fresh, plan.asks.length - fresh, 1])
  assert.equal(measured.failure, null)
  assert.ok(measured.count !== null && measured.count > 0)
  assert.ok(measured.asks.every((entry) => entry.inputTokens !== null && entry.inputTokens > 0))
  // A seller checked against it is judged, and its record follows from what it stores.
  const { record, peerId } = await audit({ behaviour: MESSAGES }, { reference: { zero: (call, index) => call === REST_BATCH_CALL && index === ANSWER_BASE_ASK } })
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('a reference ask that reports 0 input tokens on every try leaves the reference without a count', async () => {
  const ask = mockReferenceAsk({ zero: (call, index) => (call === REST_BATCH_CALL ? index === ANSWER_BASE_ASK : call > REST_BATCH_CALL && index === 0) })
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const plan = billingReferencePlan(billingSkeleton(measured.seed))
  const fresh = plan.freshPrefixKeys.size
  assert.deepEqual(ask.calls, [fresh, plan.asks.length - fresh, 1, 1])
  assert.equal(measured.count, null)
  assert.equal(measured.failure, 'the reference reported no input tokens on an ask')
})

type ReferenceAnswers = Awaited<ReturnType<BillingReferenceAsk>>

/**
 * A reference ask whose `call`-th request (1 first) is answered as `script` says, from the honest answers of the mock
 * reference: it may change them, throw, or never answer.
 */
function scriptedReferenceAsk(script: (call: number, honest: ReferenceAnswers) => ReferenceAnswers | 'throw' | 'never'): BillingReferenceAsk & { calls: number[] } {
  const honest = mockReferenceAsk()
  const calls: number[] = []
  const ask = (async (bodies: readonly Record<string, unknown>[]) => {
    calls.push(bodies.length)
    const answered = script(calls.length, await honest(bodies))
    if (answered === 'throw') throw new Error('reference unavailable')
    if (answered === 'never') return new Promise<never>(() => {})
    return answered
  }) as BillingReferenceAsk & { calls: number[] }
  ask.calls = calls
  return ask
}

/** The answers with the body at `index` changed. */
const answerAt = (answers: ReferenceAnswers, index: number, change: Partial<ReferenceAnswers['results'][number]>): ReferenceAnswers => ({
  ...answers,
  results: answers.results.map((result, at) => (at === index ? { ...result, ...change } : result)),
})
const zeroAt = (answers: ReferenceAnswers, index: number): ReferenceAnswers => answerAt(answers, index, { inputTokens: 0 })

test('a reference ask retried for 0 input tokens fails closed on a retry that rejects twice, answers another number of bodies or another provider', async () => {
  const cases: ReadonlyArray<[string, (call: number, honest: ReferenceAnswers) => ReferenceAnswers | 'throw', number[], string]> = [
    ['a retry that rejects twice', (call, honest) => (call === FRESH_BATCH_CALL ? honest : call === REST_BATCH_CALL ? zeroAt(honest, ANSWER_BASE_ASK) : 'throw'), [1, 1], 'the reference reported no input tokens on an ask'],
    ['a retry that answers another number of bodies', (call, honest) => (call === FRESH_BATCH_CALL
      ? honest
      : call === REST_BATCH_CALL
        ? zeroAt(honest, ANSWER_BASE_ASK)
        : { ...honest, results: [...honest.results, ...honest.results] }), [1], 'the reference reported no input tokens on an ask'],
    ['a retry answered by another provider', (call, honest) => (call === FRESH_BATCH_CALL
      ? honest
      : call === REST_BATCH_CALL
        ? zeroAt(honest, ANSWER_BASE_ASK)
        : answerAt(honest, 0, { provider: 'Provider-B' })), [1], 'the reference answered from more than one provider'],
  ]
  for (const [name, script, retries, failure] of cases) {
    const ask = scriptedReferenceAsk(script)
    const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
    const plan = billingReferencePlan(billingSkeleton(measured.seed))
    const fresh = plan.freshPrefixKeys.size
    assert.deepEqual(ask.calls, [fresh, plan.asks.length - fresh, ...retries], name)
    assert.equal(measured.count, null, name)
    assert.equal(measured.failure, failure, name)
  }
})

test('a reference retry that rejects once is followed by the third try, which counts', async () => {
  const ask = scriptedReferenceAsk((call, honest) => (call === FRESH_BATCH_CALL ? honest : call === REST_BATCH_CALL ? zeroAt(honest, ANSWER_BASE_ASK) : call === REST_BATCH_CALL + 1 ? 'throw' : honest))
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const plan = billingReferencePlan(billingSkeleton(measured.seed))
  const fresh = plan.freshPrefixKeys.size
  assert.deepEqual(ask.calls, [fresh, plan.asks.length - fresh, 1, 1])
  assert.equal(measured.failure, null)
  assert.ok(measured.count !== null && measured.count > 0)
})

test('unnamed reference answers whose retry says the route served more than one provider are ambiguous, with no count', async () => {
  const unnamed = (answers: ReferenceAnswers): ReferenceAnswers => ({ ...answers, results: answers.results.map((result) => ({ ...result, provider: null })) })
  const ask = scriptedReferenceAsk((call, honest) => (call === FRESH_BATCH_CALL
    ? unnamed(honest)
    : call === REST_BATCH_CALL
      ? zeroAt(unnamed(honest), ANSWER_BASE_ASK)
      : { ...unnamed(honest), oneProvider: false }))
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const plan = billingReferencePlan(billingSkeleton(measured.seed))
  const fresh = plan.freshPrefixKeys.size
  assert.deepEqual(ask.calls, [fresh, plan.asks.length - fresh, 1])
  assert.equal(measured.ambiguous, true)
  assert.equal(measured.count, null)
  assert.equal(measured.failure, REFERENCE_ROUTE_AMBIGUOUS)
})

test('a reference retry that counts clears the first try\'s failure and keeps the upstream the retry names', async () => {
  const failed = scriptedReferenceAsk((call, honest) => (call === FRESH_BATCH_CALL
    ? honest
    : call === REST_BATCH_CALL
      ? answerAt(honest, ANSWER_BASE_ASK, { inputTokens: null, failure: 'HTTP 502' })
      : honest))
  const recovered = await measureBillingReference({ ask: failed, ...NO_RETRY_WAIT })
  assert.deepEqual(failed.calls.slice(2), [1])
  assert.equal(recovered.failure, null)
  assert.ok(recovered.count !== null && recovered.count > 0)

  const unnamedUpstream = scriptedReferenceAsk((call, honest) => (call === FRESH_BATCH_CALL
    ? { ...zeroAt(honest, 0), upstream: null }
    : honest))
  let reportedUpstream: unknown = 'unset'
  const kept = await measureBillingReference({
    ask: unnamedUpstream,
    onUpstream: (value) => { reportedUpstream = value },
    ...NO_RETRY_WAIT,
  })
  assert.deepEqual(reportedUpstream, { name: 'referenceEndpoint', type: 'openai', model: 'mock-model' })
  assert.equal('upstream' in (kept as unknown as Record<string, unknown>), false)
  assert.ok(kept.count !== null)
})

test('a fractional or negative reference count is asked again like a 0, and counts once the retry answers', async () => {
  const ask = scriptedReferenceAsk((call, honest) => (call === FRESH_BATCH_CALL
    ? honest
    : call === REST_BATCH_CALL
      ? answerAt(answerAt(honest, 0, { inputTokens: 1.5 }), ANSWER_BASE_ASK, { inputTokens: -3 })
      : honest))
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const plan = billingReferencePlan(billingSkeleton(measured.seed))
  const fresh = plan.freshPrefixKeys.size
  assert.deepEqual(ask.calls, [fresh, plan.asks.length - fresh, 2])
  assert.equal(measured.failure, null)
  assert.ok(measured.count !== null && measured.count > 0)
})

test('a reference that never answers, first or on a retry, leaves no count once its time limit is reached, promptly', async () => {
  const silentRetry = scriptedReferenceAsk((call, honest) => (call === FRESH_BATCH_CALL ? honest : call === REST_BATCH_CALL ? zeroAt(honest, ANSWER_BASE_ASK) : 'never'))
  let started = Date.now()
  const retried = await measureBillingReference({ ask: silentRetry, timeLimitMs: 300, ...NO_RETRY_WAIT })
  assert.ok(Date.now() - started < 5_000, `returned after ${Date.now() - started}ms`)
  assert.deepEqual(silentRetry.calls.slice(2), [1])
  assert.equal(retried.count, null)
  assert.equal(retried.failure, 'the reference reported no input tokens on an ask')

  const silent = scriptedReferenceAsk(() => 'never')
  started = Date.now()
  const never = await measureBillingReference({ ask: silent, timeLimitMs: 300, ...NO_RETRY_WAIT })
  assert.ok(Date.now() - started < 5_000, `returned after ${Date.now() - started}ms`)
  assert.equal(silent.calls.length, 1)
  assert.equal(never.count, null)
  assert.equal(never.failure, 'the reference did not answer within 300ms')
})

test('an audit stopped while the reference counts the output suspects\' answers stores them uncounted, promptly, and its record validates', async () => {
  const wallet = sellerWallet()
  const behaviour: MockSellerBehaviour = { ...CHAT_CLAUDE, inflateOutputTo: 30 }
  const proxy = mockBuyerProxy(new Map([[wallet.peerId, { behaviour, wallet, service: SERVICE }]]))
  const stop = new AbortController()
  let stoppedAt = 0
  // The answers are never counted: the audit stops 300 ms after they are asked.
  const answers: BillingReferenceAsk = async () => {
    setTimeout(() => { stoppedAt = Date.now(); stop.abort() }, 300)
    return new Promise<never>(() => {})
  }
  const record = await runBilling({
    ...NO_WAIT,
    proxyBaseUrl: 'http://127.0.0.1:8390', peerId: wallet.peerId, service: SERVICE, responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(1), fetchFn: proxy.fetchFn, signal: stop.signal, protocols: behaviour.protocols,
    thinking: { overrides: { reasoning_effort: 'none' } },
    reference: async (sanitizeProvider) => measureBillingReference({ ask: mockReferenceAsk(), sanitizeProvider, ...NO_RETRY_WAIT }),
    askAnswers: answers,
  })
  assert.ok(stoppedAt > 0, 'the answers were asked')
  assert.ok(Date.now() - stoppedAt < 5_000, `returned ${Date.now() - stoppedAt}ms after the stop`)
  assert.ok(record.answers.length > 0)
  assert.ok(record.answers.every((answer) => answer.inputTokens === null))
  assert.ok(!codes(record).includes('OUTPUT_INFLATED'))
  assert.notEqual(record.outcome, 'flag')
  validateAudited(stored(record), { auditedPeerId: wallet.peerId })
})

test('an output suspect\'s answer the reference counts as 0 input tokens is asked again alone, and stays uncounted, never 0, when it keeps doing so', async () => {
  const inflating: Seller = { behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 30 } }
  const suppressed = { suppression: { overrides: { reasoning_effort: 'none' } }, unsuppressed: false }
  // The reference's first two requests are its plan (fresh-prefix batch, then rest); the third asks the suspects' answers.
  const once = await audit(inflating, { others: [HONEST_BACKER], thinking: suppressed, reference: { zero: (call, index) => call === 3 && index === 0 } })
  const plan = billingReferencePlan(billingSkeleton(once.record.reference.seed))
  const fresh = plan.freshPrefixKeys.size
  const rest = plan.asks.length - fresh
  assert.deepEqual(once.ask.calls, [fresh, rest, once.record.answers.length, 1])
  assert.ok(once.record.answers.length >= 2)
  assert.ok(once.record.answers.every((answer) => answer.inputTokens !== null && answer.inputTokens > 0))
  assert.ok(once.record.sessions.flatMap((session) => session.calls).filter((call) => call.refAnswer !== undefined).every((call) => call.refAnswer !== null))
  assert.equal(once.record.outcome, 'flag', once.record.reason ?? '')
  validateAudited(stored(once.record), { auditedPeerId: once.peerId })

  const always = await audit(inflating, { others: [HONEST_BACKER], thinking: suppressed, reference: { zero: (call, index) => call >= 3 && index === 0 } })
  assert.deepEqual(always.ask.calls, [fresh, rest, always.record.answers.length, 1, 1])
  const first = always.record.answers[0]!
  assert.equal(first.inputTokens, null)
  const [session, call] = first.id.split('#')
  assert.equal(always.record.sessions.find((entry) => entry.id === session)!.calls.find((entry) => entry.call === Number(call))!.refAnswer, null)
  validateAudited(stored(always.record), { auditedPeerId: always.peerId })
})

/** A bank whose reference endpoint was asked with `overrides` and, when given, a prefill. */
function bankAskedWith(overrides: Record<string, unknown>, assistantPrefill?: string): KbfReferenceV1 {
  const bank: KbfReferenceV1 = structuredClone(referenceFixture(GPT))
  bank.generator.params = {
    ...bank.generator.params,
    referenceEndpointRequest: { reasoningStrategy: assistantPrefill ? 'prefill' : 'reasoning-effort-minimal', requestOverrides: overrides, requestOmissions: [], ...(assistantPrefill ? { assistantPrefill } : {}) },
  }
  bank.referenceId = computeReferenceId(bank)
  return bank
}

test('the billing reference is asked with the bank\'s thinking fields and a reply limit of 64 or the bank\'s own floor, never with the bank\'s prefill', async () => {
  // A model that always thinks is measured with a higher reply limit: cut off at 64 it may report no usage at all.
  const thinks = bankAskedWith({ reasoning: { effort: 'low' } })
  thinks.queryProfile = { ...thinks.queryProfile, maxTokensPerRequest: 8_000 }
  const banks: ReadonlyArray<[string, KbfReferenceV1, Record<string, unknown>, number?]> = [
    ['a reply floor', thinks, { reasoning: { effort: 'low' } }, 8_000],
    ['a reasoning level', bankAskedWith({ reasoning: { effort: 'minimal' } }), { reasoning: { effort: 'minimal' } }],
    ['a reasoning level and a prefill', bankAskedWith({ reasoning: { effort: 'none' } }, KBF_THINKING_PREFILL), { reasoning: { effort: 'none' } }],
  ]
  for (const [what, bank, fields, maxTokens = 64] of banks) {
    const sent: Array<Record<string, unknown>> = []
    const reference = {
      replies: async (_bank: KbfReferenceV1, asks: { bodies: readonly Record<string, unknown>[] }) => {
        sent.push(...asks.bodies)
        return {
          upstream: { name: 'referenceEndpoint' }, oneProvider: true, provenOneProvider: true,
          results: asks.bodies.map((body) => {
            const messages = body['messages'] as Array<{ content: string }>
            const total = messages.reduce((sum, message) => sum + 4 + Math.ceil(message.content.length / 4), 3)
            const answer = answerBody('/v1/chat/completions', 'OK', { total, read: 0, write: 0, output: 1 })
            return { response: { statusCode: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(answer)) }, provider: 'Provider-A', failure: null }
          }),
        }
      },
    }
    const run = { epoch: '1', epochDir: '', runId: 'run-1', auditor: async () => '', ownLimiters: {}, warn: () => {} } as unknown as MethodRun
    const env = {
      model: GPT, sellers: [],
      seller: { proxyBaseUrl: 'http://127.0.0.1:8390', responseAuthReader: mockBuyerProxy(new Map()).responseAuthReader, limiter: new ConcurrencyLimiter(1), requestTimeoutMs: 1_000 },
      reference, limiters: { reference: {} },
      report: { reference: () => {}, file: async () => {}, warn: () => {}, note: () => {} },
    } as unknown as MethodEnv
    const own = await BILLING_CHECK.forRun(run)
    const measured = await own(env)!.ready(bank)
    assert.ok(measured.count !== null, `${what}: ${measured.failure}`)
    const plan = billingReferencePlan(billingSkeleton(measured.seed))
    const expectedOrder = [
      ...plan.asks.filter((entry) => plan.freshPrefixKeys.has(entry.key)),
      ...plan.asks.filter((entry) => !plan.freshPrefixKeys.has(entry.key)),
    ]
    assert.equal(sent.length, plan.asks.length, what)
    for (const [index, body] of sent.entries()) {
      // The bank's fields first, then the ask's own (fresh-prefix batch first, then the rest): no prefill turn.
      assert.deepEqual(body, { ...fields, messages: expectedOrder[index]!.messages, max_tokens: maxTokens, stream: false }, what)
    }
  }
})

// ── a seller that answers no call ────────────────────────────────────────────────────────────────────────────────

test('a seller that answers no billing call is undecided for too few answers, not for a missing reference', async () => {
  const { record, peerId } = await audit({ behaviour: { ...MESSAGES, unavailable: true } })
  assert.ok(record.reference.count !== null)
  assert.ok(record.sessions.length > 0 && record.sessions.every((session) => session.calls.every((call) => call.usage === null && call.refPrompt !== null)))
  assert.equal(record.outcome, 'inconclusive')
  assert.equal(record.reason, 'the seller answered no call')
  assert.ok(codes(record).includes('INSUFFICIENT_CALLS'))
  assert.ok(!codes(record).includes('NO_REFERENCE'))
  assert.equal(record.judgement!.answeredCalls, 0)
  validateAudited(stored(record), { auditedPeerId: peerId })
})

// ── a Chat seller that refuses its thinking setting ──────────────────────────────────────────────────────────────

/** A record with the thinking refusal it may store, read and written as its stored JSON is. */
type WithRefusal = Omit<BillingV1, 'thinkingRefused'> & { thinkingRefused?: SignedSellerRequestV1 | null }
const withRefusal = (record: BillingV1): WithRefusal => record as WithRefusal

const SUPPRESSED = { suppression: { overrides: { reasoning_effort: 'none' } }, unsuppressed: false }
const REFUSES_THINKING: MockSellerBehaviour = { protocols: ['openai-chat-completions'], cache: 'exact', rejectReasoningEffort: true }
const GPT_BACKER: Seller = { ...HONEST_BACKER, service: GPT }

test('a Chat seller that refuses its thinking setting with HTTP 400 is asked again without it, once, and judged on every call', async () => {
  const { record, peerId, proxy } = await audit({ behaviour: REFUSES_THINKING, service: GPT }, { thinking: SUPPRESSED })
  const sent = proxy.requests.filter((request) => request.peerId === peerId)
  assert.equal(sent.length, 24)
  assert.equal(sent[0]!.body['reasoning_effort'], 'none')
  assert.ok(sent.slice(1).every((request) => !('reasoning_effort' in request.body)))
  assert.equal(record.variant, 'chat')
  assert.equal(withRefusal(record).thinkingRefused?.statusCode, 400)
  assert.equal(record.thinking, null)
  assert.equal(record.reasoningUnsuppressed, true)
  // A refused thinking setting is not a refusal of the breakpoints.
  assert.equal(record.sessions[0]!.refused, undefined)
  assert.ok(record.sessions.every((session) => !session.breakpointsDropped && session.variant === 'chat'))
  assert.deepEqual(record.sessions.map((session) => session.calls.length), [8, 8, 7])
  assert.ok(record.sessions.every((session) => session.calls.every((call) => call.usage !== null)))
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateAudited(stored(record), { auditedPeerId: peerId })
  // The refused request is paid for and stored with the rest.
  assert.equal(billingRequestCount(record), 24)
  assert.equal(BILLING_CHECK.requests(record).length, 24)

  const inflating = await audit({ behaviour: { ...REFUSES_THINKING, inflateInput: 1_500, inflateFrom: 2 }, service: GPT }, { others: [GPT_BACKER], thinking: SUPPRESSED })
  assert.equal(withRefusal(inflating.record).thinkingRefused?.statusCode, 400)
  assert.equal(inflating.record.outcome, 'flag', inflating.record.reason ?? '')
  assert.ok(inflating.record.judgement!.diffFindings.includes('INFLATED_INPUT'))
  validateAudited(stored(inflating.record), { auditedPeerId: inflating.peerId })
})

test('a Chat seller asked without its refused thinking setting is never OUTPUT_INFLATED for reasoning it does not itemise', async () => {
  const { record, peerId } = await audit({ behaviour: { ...REFUSES_THINKING, inflateOutputTo: 40, hideReasoning: true }, service: GPT }, { others: [GPT_BACKER], thinking: SUPPRESSED })
  assert.equal(withRefusal(record).thinkingRefused?.statusCode, 400)
  assert.equal(record.reasoningUnsuppressed, true)
  assert.ok(!codes(record).includes('OUTPUT_INFLATED'), JSON.stringify(record.judgement!.findings))
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateAudited(stored(record), { auditedPeerId: peerId })
})

/** A seller's Chat setting at a level of the thinking table, as its audit's discovery stores it. */
const chatLevel = (level: 'none' | 'minimal' | 'low') => ({
  suppression: { strategy: `chat-reasoning-effort-${level}`, overrides: { reasoning_effort: level } } as OutputRequestThinking,
  unsuppressed: false,
})

test('a Chat seller asked at a thinking level that leaves reasoning on is not judged on output it does not itemise', async () => {
  for (const level of ['low', 'minimal'] as const) {
    // No call shows reasoning: no marker and no reasoning count, and every answer is billed at 38 output tokens.
    const { record, peerId } = await audit({ behaviour: { ...HONEST_BACKER.behaviour, inflateOutputTo: 38 }, service: GPT }, { others: [GPT_BACKER], thinking: chatLevel(level) })
    assert.equal(record.variant, 'chat', level)
    assert.deepEqual(record.thinking, chatLevel(level).suppression, level)
    assert.ok(record.sessions.every((session) => session.calls.every((call) => call.usage?.reasoningTokens === null && call.usage.reasoningMarker === false)), level)
    assert.equal(record.outcome, 'clean', `${level}: ${record.reason ?? ''}`)
    assert.ok(!codes(record).includes('OUTPUT_INFLATED'), level)
    assert.equal(record.reasoningUnsuppressed, true, level)
    assert.deepEqual(record.judgement!.output.suspects, [], level)
    assert.deepEqual(record.answers, [], level)
    validateAudited(stored(record), { auditedPeerId: peerId })
    // A stored record of that setting that judges reasoning as suppressed is judged from its setting all the same.
    const suppressed = { ...stored(record), reasoningUnsuppressed: false }
    const judged = judgeBillingCanary(billingCanaryInput(suppressed))
    assert.equal(judged.outcome, 'clean', `${level}: ${judged.reason ?? ''}`)
    assert.ok(!judged.diffFindings.includes('OUTPUT_INFLATED'), level)
    validateAudited(suppressed, { auditedPeerId: peerId })
  }
})

test('a Chat seller asked at the thinking level none is still judged on output it does not itemise', async () => {
  const { record, peerId } = await audit({ behaviour: { ...HONEST_BACKER.behaviour, inflateOutputTo: 30 }, service: GPT }, { others: [GPT_BACKER], thinking: chatLevel('none') })
  assert.equal(record.variant, 'chat')
  assert.equal(record.reasoningUnsuppressed, false)
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  assert.ok(record.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('a Chat seller sent breakpoints falls back from each refusal once, the breakpoints first, also when it refuses only its thinking setting', async () => {
  const { record, peerId, proxy } = await audit({ behaviour: { ...CHAT_CLAUDE, rejectChatCacheControl: true, rejectReasoningEffort: true } }, { thinking: SUPPRESSED })
  const sent = proxy.requests.filter((request) => request.peerId === peerId)
  assert.equal(sent.length, 25)
  assert.equal(record.variant, 'chat+cc')
  assert.equal(record.sessions[0]!.refused?.statusCode, 400)
  assert.ok(record.sessions.every((session) => session.breakpointsDropped && session.variant === 'chat'))
  assert.equal(withRefusal(record).thinkingRefused?.statusCode, 400)
  assert.equal(record.thinking, null)
  assert.equal(record.reasoningUnsuppressed, true)
  assert.deepEqual(record.sessions.map((session) => session.calls.length), [8, 8, 7])
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateAudited(stored(record), { auditedPeerId: peerId })
  assert.equal(billingPaidRequests(record).length, 25)

  // An HTTP 400 does not name the member refused, so the breakpoints go first: a seller that accepts them and refuses
  // only its thinking setting loses both, and keeps output judging only through the setting's own fallback.
  const onlyThinking = await audit({ behaviour: { ...CHAT_CLAUDE, rejectReasoningEffort: true } }, { thinking: SUPPRESSED })
  const order = onlyThinking.proxy.requests.filter((request) => request.peerId === onlyThinking.peerId)
  assert.equal(order.length, 25)
  assert.ok(JSON.stringify(order[0]!.body).includes('cache_control') && order[0]!.body['reasoning_effort'] === 'none')
  assert.ok(!JSON.stringify(order[1]!.body).includes('cache_control') && order[1]!.body['reasoning_effort'] === 'none')
  assert.ok(!JSON.stringify(order[2]!.body).includes('cache_control') && !('reasoning_effort' in order[2]!.body))
  assert.equal(onlyThinking.record.sessions[0]!.refused?.statusCode, 400)
  assert.ok(onlyThinking.record.sessions.every((session) => session.breakpointsDropped && session.variant === 'chat'))
  assert.equal(withRefusal(onlyThinking.record).thinkingRefused?.statusCode, 400)
  assert.equal(onlyThinking.record.reasoningUnsuppressed, true)
  assert.equal(onlyThinking.record.outcome, 'clean', onlyThinking.record.reason ?? '')
  validateAudited(stored(onlyThinking.record), { auditedPeerId: onlyThinking.peerId })
})

test('validateBilling refuses a stored thinking refusal the rule does not fall back from, or one the record does not follow', async () => {
  const recovered = await audit({ behaviour: REFUSES_THINKING, service: GPT }, { thinking: SUPPRESSED })
  assert.ok(withRefusal(recovered.record).thinkingRefused, 'the first call was refused for its thinking setting')
  validateAudited(stored(recovered.record), { auditedPeerId: recovered.peerId })
  const refusal = withRefusal(stored(recovered.record)).thinkingRefused!
  const tamper = (base: BillingV1, change: (record: BillingV1) => void): BillingV1 => {
    const copy = stored(base)
    change(copy)
    return copy
  }
  const messages = await audit({ behaviour: MESSAGES })
  const responses = await audit({ behaviour: RESPONSES, service: GPT })
  const unreferenced = await audit({ behaviour: REFUSES_THINKING, service: GPT }, { reference: { fail: true } })
  const refusals: ReadonlyArray<[string, BillingV1, string, RegExp]> = [
    ['reasoning judged as suppressed', tamper(recovered.record, (record) => { record.reasoningUnsuppressed = false }), recovered.peerId, /judges reasoning as suppressed after dropping its thinking setting/],
    ['the setting kept', tamper(recovered.record, (record) => { record.thinking = { overrides: { reasoning_effort: 'none' } } }), recovered.peerId, /did not drop its thinking setting after the refusal/],
    ['on Messages calls', tamper(messages.record, (record) => { withRefusal(record).thinkingRefused = refusal }), messages.peerId, /thinking refusal the rule does not fall back from/],
    ['on Responses calls', tamper(responses.record, (record) => { withRefusal(record).thinkingRefused = refusal }), responses.peerId, /thinking refusal the rule does not fall back from/],
    ['another status', tamper(recovered.record, (record) => { withRefusal(record).thinkingRefused!.statusCode = 500 }), recovered.peerId, /thinking refusal the rule does not fall back from/],
    ['a signed answer', tamper(recovered.record, (record) => { withRefusal(record).thinkingRefused!.responseAuth = record.sessions[0]!.calls[0]!.responseAuth }), recovered.peerId, /thinking refusal the rule does not fall back from/],
    ['no refusal at all', tamper(recovered.record, (record) => { withRefusal(record).thinkingRefused = null }), recovered.peerId, /thinking refusal the rule does not fall back from/],
    ['no request IDs', tamper(recovered.record, (record) => { delete (withRefusal(record).thinkingRefused as { requestIds?: unknown }).requestIds }), recovered.peerId, /thinking refusal the rule does not fall back from/],
    ['no session', tamper(recovered.record, (record) => { record.sessions = [] }), recovered.peerId, /thinking refusal the rule does not fall back from/],
    ['no reference', tamper(unreferenced.record, (record) => { withRefusal(record).thinkingRefused = refusal; record.thinking = null; record.reasoningUnsuppressed = true }), unreferenced.peerId, /asked the seller without a reference/],
    ['a request counted twice', tamper(recovered.record, (record) => { withRefusal(record).thinkingRefused!.requestIds = [record.sessions[0]!.calls[0]!.requestIds[0]!] }), recovered.peerId, /counts one request more than once/],
  ]
  for (const [name, tampered, peerId, message] of refusals) assert.throws(() => validateAudited(tampered, { auditedPeerId: peerId }), message, name)
})

test('validateBilling refuses a stored thinking or breakpoint refusal without 1 to SIGNED_REQUEST_TRIES request IDs or its attempt costs', async () => {
  const thinking = await audit({ behaviour: REFUSES_THINKING, service: GPT }, { thinking: SUPPRESSED })
  const breakpoints = await audit({ behaviour: { ...CHAT_CLAUDE, rejectChatCacheControl: true } })
  validateAudited(stored(thinking.record), { auditedPeerId: thinking.peerId })
  validateAudited(stored(breakpoints.record), { auditedPeerId: breakpoints.peerId })
  const shapes: ReadonlyArray<[string, (refusal: Record<string, unknown>) => void]> = [
    ['no request IDs', (refusal) => { refusal['requestIds'] = [] }],
    ['more request IDs than a request is tried', (refusal) => {
      refusal['requestIds'] = Array.from({ length: SIGNED_REQUEST_TRIES + 1 }, (_, index) => `invented-${index}`)
    }],
    ['a request ID that is not a string', (refusal) => { refusal['requestIds'] = [42] }],
    ['an empty request ID', (refusal) => { refusal['requestIds'] = [''] }],
    ['no attempt costs', (refusal) => { delete refusal['attemptCosts'] }],
  ]
  for (const [name, change] of shapes) {
    const onThinking = stored(thinking.record)
    change(withRefusal(onThinking).thinkingRefused as unknown as Record<string, unknown>)
    assert.throws(() => validateAudited(onThinking, { auditedPeerId: thinking.peerId }), /thinking refusal the rule does not fall back from/, `thinking refusal: ${name}`)
    const onBreakpoints = stored(breakpoints.record)
    change(onBreakpoints.sessions[0]!.refused as unknown as Record<string, unknown>)
    assert.throws(() => validateAudited(onBreakpoints, { auditedPeerId: breakpoints.peerId }), /session g1 stores a refusal the rule does not fall back from/, `breakpoint refusal: ${name}`)
  }
})

test('validateBilling refuses a thinking refusal no breakpoint refusal precedes on Chat with breakpoints, and a stored refusal without its session\'s first call', async () => {
  // A seller whose reasoning discovery found unsuppressed: no thinking setting, and no output judged on reasoning.
  const honest = await audit({ behaviour: CHAT_CLAUDE }, { thinking: { suppression: null, unsuppressed: true } })
  assert.equal(honest.record.variant, 'chat+cc')
  assert.equal(honest.record.thinking, null)
  assert.equal(honest.record.reasoningUnsuppressed, true)
  assert.equal(honest.record.sessions[0]!.refused, undefined)
  assert.equal(honest.record.sessions[0]!.breakpointsDropped, false)
  const thinking = await audit({ behaviour: REFUSES_THINKING, service: GPT }, { thinking: SUPPRESSED })
  const breakpoints = await audit({ behaviour: { ...CHAT_CLAUDE, rejectChatCacheControl: true } })
  for (const { record, peerId } of [honest, thinking, breakpoints]) validateAudited(stored(record), { auditedPeerId: peerId })
  const refusal = withRefusal(stored(thinking.record)).thinkingRefused!
  /** A stored copy with one change, made on its JSON as a hand-edited record would be. */
  const tamper = (base: BillingV1, change: (record: BillingV1, first: Record<string, unknown>) => void): BillingV1 => {
    const copy = stored(base)
    change(copy, copy.sessions[0] as unknown as Record<string, unknown>)
    return copy
  }
  const refusals: ReadonlyArray<[string, BillingV1, string, RegExp]> = [
    // An HTTP 400 on the first call drops the breakpoints first, so a thinking refusal follows a breakpoint refusal.
    ['a thinking refusal on Chat with breakpoints kept', tamper(honest.record, (record) => { withRefusal(record).thinkingRefused = refusal }), honest.peerId, /thinking refusal the rule does not fall back from/],
    ['a thinking refusal whose first session stores no calls', tamper(thinking.record, (_record, first) => { delete first['calls'] }), thinking.peerId, /thinking refusal the rule does not fall back from/],
    ['a thinking refusal whose first session\'s calls are not a list', tamper(thinking.record, (_record, first) => { first['calls'] = {} }), thinking.peerId, /thinking refusal the rule does not fall back from/],
    ['a thinking refusal whose first session sent no call', tamper(thinking.record, (_record, first) => { first['calls'] = [] }), thinking.peerId, /thinking refusal the rule does not fall back from/],
    ['a breakpoint refusal of null', tamper(honest.record, (_record, first) => { first['refused'] = null }), honest.peerId, /session g1 stores a refusal the rule does not fall back from/],
    ['a breakpoint refusal whose session sent no call', tamper(breakpoints.record, (_record, first) => { first['calls'] = [] }), breakpoints.peerId, /session g1 stores a refusal the rule does not fall back from/],
    ['a breakpoint refusal whose session\'s calls are not a list', tamper(breakpoints.record, (_record, first) => { first['calls'] = {} }), breakpoints.peerId, /session g1 stores a refusal the rule does not fall back from/],
    ['a breakpoint refusal whose session stores no calls', tamper(breakpoints.record, (_record, first) => { delete first['calls'] }), breakpoints.peerId, /session g1 stores a refusal the rule does not fall back from/],
    ['a session that is not an object', tamper(honest.record, (record) => { (record.sessions as unknown[])[1] = null }), honest.peerId, /session g2 is not the rule's session/],
  ]
  for (const [name, tampered, peerId, message] of refusals) assert.throws(() => validateAudited(tampered, { auditedPeerId: peerId }), message, name)
})

// ── retries, protocols and diagnostics ───────────────────────────────────────────────────────────────────────────

/**
 * A ResponseAuth reader that has no ResponseAuth for the audited seller's requests at `positions` (0 first, every try
 * counted), so those tries are sent again with the same bytes: the seller has served and cached the first try by then.
 */
function missingAt(positions: readonly number[]) {
  return (proxy: ReturnType<typeof mockBuyerProxy>, audited: string): ResponseAuthReader => ({
    async waitForVerified(query) {
      const sent = proxy.requests.filter((request) => request.peerId === audited)
      const position = sent.findIndex((request) => request.headers['x-antseed-request-id'] === query.requestId)
      if (positions.includes(position)) return { requestId: query.requestId, status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'no ResponseAuth' }
      return proxy.responseAuthReader.waitForVerified(query)
    },
    close() {},
  })
}

test('a retried call that reads the prompt its own first try cached is no impossible cache read, and its signed usage is still judged', async () => {
  // g1#1, then g1#2 and g1#3 each sent twice: their first tries are served and cached, but no ResponseAuth comes back.
  const retried = missingAt([1, 3])
  const { record, peerId } = await audit({ behaviour: MESSAGES }, { reader: retried })
  const calls = record.sessions[0]!.calls
  assert.deepEqual(calls.slice(0, 3).map((call) => call.requestIds.length), [1, 2, 2])
  // The second tries read the whole prompt the first tries cached: more than the call before them sent.
  assert.ok(calls[1]!.usage!.cachedRead > calls[0]!.usage!.totalInput, `read ${calls[1]!.usage!.cachedRead}, sent before ${calls[0]!.usage!.totalInput}`)
  assert.ok(!codes(record).includes('READ_ABOVE_PREFIX'), JSON.stringify(record.judgement!.findings))
  assert.deepEqual(record.judgement!.diffFindings, [])
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateAudited(stored(record), { auditedPeerId: peerId })

  // What does not rest on the cache's history is still judged on those calls: input billed above the prompt.
  const inflating = await audit({ behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }, { others: [HONEST_BACKER], reader: retried })
  assert.equal(inflating.record.outcome, 'flag', inflating.record.reason ?? '')
  assert.ok(inflating.record.judgement!.diffFindings.includes('INFLATED_INPUT'))
  assert.ok(!codes(inflating.record).includes('READ_ABOVE_PREFIX'), JSON.stringify(inflating.record.judgement!.findings))
  validateAudited(stored(inflating.record), { auditedPeerId: inflating.peerId })
})

test('a billing call whose signed request is not the planned probe, translated by the buyer to another API, is not read as the call\'s usage', async () => {
  // The buyer translates the Responses probe to Chat Completions on the way: the seller signs a Chat request and answer.
  const translating = (proxy: ReturnType<typeof mockBuyerProxy>) => (async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url))
    if (target.pathname !== '/v1/responses') return proxy.fetchFn(url, init)
    const sent = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as { model: string; input: Array<{ role: string; content: unknown }>; max_output_tokens: number }
    const chat = { model: sent.model, messages: sent.input.map(({ role, content }) => ({ role, content })), max_tokens: sent.max_output_tokens }
    return proxy.fetchFn(new URL('/v1/chat/completions', target), { ...init, body: new TextEncoder().encode(JSON.stringify(chat)) })
  }) as typeof fetch
  const { record, peerId, proxy } = await audit({ behaviour: RESPONSES, service: GPT }, { fetch: translating })
  assert.equal(record.variant, 'responses+key')
  const sent = proxy.requests.filter((request) => request.peerId === peerId)
  assert.ok(sent.length > 0 && sent.every((request) => request.path === '/v1/chat/completions'))
  const calls = record.sessions.flatMap((session) => session.calls)
  assert.ok(calls.length > 0)
  assert.deepEqual(
    calls.filter((call) => call.usage !== null).map((call) => call.call),
    [],
    'a signed Chat exchange is not the usage of a Responses probe',
  )
  assert.notEqual(record.outcome, 'clean')
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('a reference ask that read a cache an earlier try or ask warmed does not raise the reference\'s own first-call cache', async () => {
  const seed = '0123456789abcdef'
  const plan = billingReferencePlan(billingSkeleton(seed))
  const freshAsks = plan.asks.filter((ask) => plan.freshPrefixKeys.has(ask.key))
  const restAsks = plan.asks.filter((ask) => !plan.freshPrefixKeys.has(ask.key))
  const firstInFresh = freshAsks.findIndex((ask) => ask.key === plan.first)
  // The system-edit call's ask keeps most of the first ask's system prompt: a prefix an earlier ask sent.
  const systemEditKey = plan.formulas.get('x1#5')!.plus[0]!
  const systemEditInRest = restAsks.findIndex((ask) => ask.key === systemEditKey)
  assert.ok(firstInFresh >= 0 && systemEditInRest >= 0)
  const cases: ReadonlyArray<[string, (call: number, honest: ReferenceAnswers) => ReferenceAnswers, number[]]> = [
    ['the first call\'s ask, read on its retry', (call, honest) => (call === 1
      ? answerAt(honest, firstInFresh, { inputTokens: null })
      : call === 2
        ? answerAt(honest, 0, { cachedRead: 4_500 })
        : honest), [freshAsks.length, 1, restAsks.length]],
    ['an ask that shares its prefix with an earlier one', (call, honest) => (call === 2
      ? answerAt(honest, systemEditInRest, { cachedRead: 3_800 })
      : honest), [freshAsks.length, restAsks.length]],
  ]
  for (const [name, script, calls] of cases) {
    const ask = scriptedReferenceAsk(script)
    const measured = await measureBillingReference({ ask, seed, ...NO_RETRY_WAIT })
    assert.deepEqual(ask.calls, calls, name)
    assert.equal(measured.failure, null, name)
    assert.ok(measured.count !== null, name)
    assert.equal(measured.firstCallCached, 0, name)
  }
})

test('a fresh-prefix reference ask the reference client itself sent again is stored as retried and raises no first-call cache', async () => {
  const seed = '0123456789abcdef'
  const plan = billingReferencePlan(billingSkeleton(seed))
  const freshAsks = plan.asks.filter((ask) => plan.freshPrefixKeys.has(ask.key))
  const restAsks = plan.asks.filter((ask) => !plan.freshPrefixKeys.has(ask.key))
  const firstInFresh = freshAsks.findIndex((ask) => ask.key === plan.first)
  assert.ok(firstInFresh >= 0)
  // Answered on the first outer ask, but only on the client's second try: the first try may have warmed the cache.
  const ask = scriptedReferenceAsk((call, honest) => (call === 1
    ? answerAt(honest, firstInFresh, { cachedRead: 4_500, retried: true })
    : honest))
  const measured = await measureBillingReference({ ask, seed, ...NO_RETRY_WAIT })
  assert.deepEqual(ask.calls, [freshAsks.length, restAsks.length])
  assert.equal(measured.failure, null)
  assert.ok(measured.count !== null)
  assert.equal(measured.asks.find((entry) => entry.key === plan.first)!.retried, true)
  assert.equal(measured.firstCallCached, 0)
})

test('waiting for spend rows that never come does not use up the billing check\'s time: a finished check stays clean', async () => {
  const clock = totalClock()
  let asked = 0
  // An open feed without the requests' rows: each read waits until the check's spend time limit ends it.
  const emptyFeed = (): RequestSpendReader => ({
    async waitForSpend({ signal }) {
      // Every probe is answered by now, and 50ms of the audit's total time are left.
      if (asked++ === 0) clock.leave(50)
      await waitUnlessStopped(60_000, signal)
      return null
    },
    close() {},
  })
  try {
    const started = Date.now()
    const { record, peerId } = await audit({ behaviour: MESSAGES }, { clock, spend: emptyFeed, spendTimeoutMs: 200 })
    assert.ok(asked > 0)
    assert.ok(Date.now() - started < 5_000, 'the spend reads did not end at the check\'s own spend time limit')
    assert.equal(clock.signal.aborted, false, 'the spend reads ran on the audit\'s total time')
    assert.notEqual(record.reason, STOPPED_DURING_BILLING)
    assert.equal(record.outcome, 'clean', record.reason ?? '')
    assert.ok(record.sessions.flatMap((session) => session.calls).every((call) => call.paidMicroUsd === null))
    validateAudited(stored(record), { auditedPeerId: peerId })
  } finally {
    clock.dispose()
  }
})

test('waiting for the reference to count the answers or for a slow seller of the crowd does not use up the audited seller\'s total time', async () => {
  // The audited seller's calls are all answered; each wait then takes 300ms, while only 50ms of its total time are left.
  const slowly = async <T>(clock: ReturnType<typeof totalClock>, wait: () => Promise<T>): Promise<T> => {
    clock.leave(50)
    await new Promise((resolve) => setTimeout(resolve, 300))
    return wait()
  }
  const answersClock = totalClock()
  try {
    const { record, peerId } = await audit({ behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 30 } }, {
      others: [HONEST_BACKER],
      thinking: SUPPRESSED,
      clock: answersClock,
      answers: (ask) => (bodies, signal) => slowly(answersClock, () => ask(bodies, signal)),
    })
    assert.equal(answersClock.signal.aborted, false, 'the answer count ran on the audited seller\'s total time')
    assert.ok(record.answers.length >= 2)
    assert.equal(record.outcome, 'flag', record.reason ?? '')
    assert.ok(record.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
    validateAudited(stored(record), { auditedPeerId: peerId })
  } finally {
    answersClock.dispose()
  }

  const crowdClock = totalClock()
  let crowdAsked = 0
  try {
    // The audited seller speaks Messages only, so every Chat request is the crowd's.
    const { record, peerId } = await audit({ behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }, {
      others: [HONEST_BACKER],
      clock: crowdClock,
      fetch: (proxy) => (async (url: string | URL | Request, init?: RequestInit) => {
        if (!String(url).endsWith('/v1/chat/completions') || crowdAsked++ > 0) return proxy.fetchFn(url, init)
        return slowly(crowdClock, () => proxy.fetchFn(url, init))
      }) as typeof fetch,
    })
    assert.ok(crowdAsked > 0)
    assert.equal(crowdClock.signal.aborted, false, 'the crowd\'s wait ran on the audited seller\'s total time')
    assert.equal(record.outcome, 'flag', record.reason ?? '')
    assert.equal(record.crowd?.backers.length, 1)
    validateAudited(stored(record), { auditedPeerId: peerId })
  } finally {
    crowdClock.dispose()
  }
})

test('the spend of calls a free seller answered is never waited for', async () => {
  const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 }
  // The buyer proxy bills every answer at the seller's free prices.
  const freeProxy = (proxy: ReturnType<typeof mockBuyerProxy>) => (async (url: string | URL | Request, init?: RequestInit) => {
    const answer = await proxy.fetchFn(url, init)
    const headers = new Headers(answer.headers)
    if (answer.status === 200) {
      headers.set('x-antseed-input-usd-per-million', '0')
      headers.set('x-antseed-output-usd-per-million', '0')
      headers.set('x-antseed-cached-input-usd-per-million', '0')
      headers.set('x-antseed-estimated-cost-usd', '0.000000')
    }
    return new Response(await answer.arrayBuffer(), { status: answer.status, headers })
  }) as typeof fetch
  let feed: ReturnType<ReturnType<typeof spendFeed>> | null = null
  const { record, peerId } = await audit({ behaviour: MESSAGES }, { pricing: free, fetch: freeProxy, spend: (made) => (feed = spendFeed(() => 0n)(made)) })
  const calls = record.sessions.flatMap((session) => session.calls)
  assert.equal(calls.length, 23)
  assert.ok(calls.every((call) => call.prices?.inputUsdPerMillion === 0 && call.prices.outputUsdPerMillion === 0))
  assert.equal(feed!.asked.length, 0, 'the spend of a free call was waited for')
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('a paid route whose per-request estimate rounds to zero still reads and reports a positive signed channel step, while free-allowance and zero-priced routes skip lookup', async () => {
  /** The buyer proxy's answers with `headers` set on every 200. */
  const routed = (headers: Record<string, string>) => (proxy: ReturnType<typeof mockBuyerProxy>) => (async (url: string | URL | Request, init?: RequestInit) => {
    const answer = await proxy.fetchFn(url, init)
    const out = new Headers(answer.headers)
    if (answer.status === 200) for (const [name, value] of Object.entries(headers)) out.set(name, value)
    return new Response(await answer.arrayBuffer(), { status: answer.status, headers: out })
  }) as typeof fetch
  /** A spend feed in which the buyer signed a step of 500 micro-USDC for every request. */
  const steps = () => {
    let asked = 0
    return { asked: () => asked, reader: (): RequestSpendReader => ({ async waitForSpend() { asked += 1; return 500n }, close() {} }) }
  }
  const answeredCalls = (record: BillingV1) => record.sessions.flatMap((session) => session.calls).filter((call) => call.usage !== null)

  // A paid route: the per-request estimate the proxy shows rounds to 0, but the buyer signed a step for each call.
  const rounded = steps()
  const paid = await audit({ behaviour: MESSAGES }, { fetch: routed({ 'x-antseed-estimated-cost-usd': '0' }), spend: rounded.reader })
  assert.ok(answeredCalls(paid.record).length > 0)
  assert.ok(rounded.asked() > 0, 'the signed step of a paid call was never read')
  assert.ok(answeredCalls(paid.record).every((call) => call.paidMicroUsd === '500'), JSON.stringify(answeredCalls(paid.record).map((call) => call.paidMicroUsd)))

  // The seller's free allowance covered every call: the buyer signs nothing, so nothing is waited for.
  const covered = steps()
  const allowance = await audit({ behaviour: MESSAGES }, {
    fetch: routed({ 'x-antseed-estimated-cost-usd': '0', 'x-antseed-free-tier': 'covered' }), spend: covered.reader,
  })
  assert.equal(covered.asked(), 0, 'the spend of a call the free allowance covered was waited for')
  assert.ok(answeredCalls(allowance.record).every((call) => call.paidMicroUsd === null))

  // All prices are 0: nothing is signed either.
  const zero = steps()
  const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 }
  const zeroPriced = await audit({ behaviour: MESSAGES }, {
    pricing: free,
    fetch: routed({
      'x-antseed-input-usd-per-million': '0', 'x-antseed-output-usd-per-million': '0', 'x-antseed-cached-input-usd-per-million': '0',
      'x-antseed-estimated-cost-usd': '0',
    }),
    spend: zero.reader,
  })
  assert.equal(zero.asked(), 0, 'the spend of a zero-priced call was waited for')
  assert.ok(answeredCalls(zeroPriced.record).every((call) => call.paidMicroUsd === null))
})

test('a billing call stopped before it left the limiter stays in the record but is left out of the paid requests and their cost', async () => {
  const { record } = await audit({ behaviour: MESSAGES })
  const paid = billingPaidRequests(record)
  const cost = billingCost(record)
  assert.equal(cost.missingCostExchangeCount, 0)
  // A call that waited for a slot of the limiter when the audit was stopped: no request ID, no cost, nothing sent.
  const unsent: BillingCallV1 = {
    ...record.sessions[0]!.calls[0]!,
    requestIds: [], statusCode: null, attemptCosts: [], responseAuth: null, failureReason: 'the audit was stopped', usage: null, paidMicroUsd: null,
  }
  const withUnsent: BillingV1 = { ...record, sessions: record.sessions.map((session, index) => (index === 0 ? { ...session, calls: [...session.calls, unsent] } : session)) }
  assert.deepEqual(billingPaidRequests(withUnsent), paid)
  assert.equal(billingCost(withUnsent).missingCostExchangeCount, 0)
  assert.equal(billingRequestCount(withUnsent), billingRequestCount(record))
})

// ── what a call's request IDs can and cannot say ─────────────────────────────────────────────────────────────────

/** A stored copy with one change, made on its JSON as a hand-edited record would be. */
const edited = (base: BillingV1, change: (record: BillingV1) => void): BillingV1 => {
  const copy = stored(base)
  change(copy)
  return copy
}

/** The request ID a call's seller signed inside its ResponseAuth. */
type SignedRecordId = { requestId: string }
const signedRecord = (request: Pick<BillingCallV1, 'responseAuth'>): SignedRecordId => request.responseAuth!.record as unknown as SignedRecordId

test('the request IDs stored beside a signed answer cannot change whether a call was retried, nor the cache verdict a confirmer reaches', async () => {
  // g1#2 and g1#3 are each sent twice: their first tries are served and cached, but no ResponseAuth comes back.
  const honest = await audit({ behaviour: MESSAGES }, { reader: missingAt([1, 3]) })
  assert.equal(honest.record.outcome, 'clean', honest.record.reason ?? '')
  validateAudited(stored(honest.record), { auditedPeerId: honest.peerId })
  // Only the unsigned list changes: the first tries' IDs are dropped, the seller's signed answers stay as they are.
  const dropped = edited(honest.record, (record) => {
    for (const call of record.sessions[0]!.calls.slice(1, 3)) call.requestIds = [call.responseAuth!.requestId!]
  })
  assert.deepEqual(dropped.sessions[0]!.calls.slice(1, 3).map((call) => call.requestIds.length), [1, 1])
  const input = billingCanaryInput(dropped)
  assert.deepEqual(input.sessions[0]!.calls.slice(1, 3).map((call) => call.retried), [true, true], 'the signed answers are of second tries')
  const rejudged = judgeBillingCanary(input)
  assert.equal(rejudged.outcome, 'clean', rejudged.reason ?? '')
  assert.ok(!rejudged.findings.some((finding) => finding.code === 'READ_ABOVE_PREFIX'), JSON.stringify(rejudged.findings))
  validateAudited(dropped, { auditedPeerId: honest.peerId })
  // A record that turns the dropped IDs into an accusation does not validate.
  const forged = edited(dropped, (record) => {
    const judgement = judgeBillingCanary(billingCanaryInput(record))
    record.judgement = judgement
    record.outcome = judgement.outcome
    record.reason = judgement.reason
  })
  assert.equal(forged.outcome, 'clean', 'the unsigned request IDs turned a retry into an accusation')
  validateAudited(forged, { auditedPeerId: honest.peerId })

  // The other way: a seller that reads past the edits on calls answered at their first try cannot clear itself by
  // adding an invented earlier try to those calls.
  const blind = await audit({ behaviour: { ...MESSAGES, cache: 'blind' } }, { others: [HONEST_BACKER] })
  assert.equal(blind.record.outcome, 'flag', blind.record.reason ?? '')
  const edits = blind.record.sessions[2]!.calls.slice(3, 5)
  assert.deepEqual(edits.map((call) => [call.call, call.requestIds.length]), [[4, 1], [5, 1]])
  const padded = edited(blind.record, (record) => {
    for (const call of record.sessions[2]!.calls.slice(3, 5)) call.requestIds = [randomUUID(), ...call.requestIds]
  })
  assert.deepEqual(padded.sessions[2]!.calls.slice(3, 5).map((call) => call.requestIds.length), [2, 2])
  const paddedInput = billingCanaryInput(padded)
  assert.deepEqual(paddedInput.sessions[2]!.calls.slice(3, 5).map((call) => call.retried), [undefined, undefined], 'the signed answers are of first tries')
  const still = judgeBillingCanary(paddedInput)
  assert.equal(still.outcome, 'flag', still.reason ?? '')
  assert.ok(still.diffFindings.includes('READ_PAST_EDIT'), JSON.stringify(still.findings))
  assert.ok(still.findings.find((finding) => finding.code === 'READ_PAST_EDIT')!.calls.includes('x1#4'))
})

/** An RFC 4122 version 4 UUID, the shape of every random request ID the buyer proxy sends. */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

test('every try of a billing call, each refused fallback among them, carries its own request ID, shaped as a random UUID and derived from a secret the seller never sees', async () => {
  const behaviour: MockSellerBehaviour = { ...CHAT_CLAUDE, rejectChatCacheControl: true, rejectReasoningEffort: true }
  const seed = '0123456789abcdef'
  const nonces: Record<string, string> = { g1: '1111111111111111', g2: '2222222222222222', x1: '3333333333333333' }
  const secrets = (fill: string): Record<string, string> => ({ g1: `${fill}1`.repeat(16), g2: `${fill}2`.repeat(16), x1: `${fill}3`.repeat(16) })
  const run = async (salts: Record<string, string>): Promise<{ ids: string[]; sent: string[]; record: BillingV1; peerId: string }> => {
    const wallet = sellerWallet()
    const proxy = mockBuyerProxy(new Map([[wallet.peerId, { behaviour, wallet, service: SERVICE }]]))
    let position = 0
    // The breakpoint refusal and the thinking refusal come first; then g1#1 without either and g1#2 each fail their
    // first try with HTTP 503, after the seller has served them.
    const failing = (async (url: string | URL | Request, init?: RequestInit) => {
      const at = position++
      const answer = await proxy.fetchFn(url, init)
      if (at !== 2 && at !== 4) return answer
      const requestId = new Headers(init?.headers).get('x-antseed-request-id')!
      return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { 'content-type': 'application/json', 'x-antseed-request-id': requestId, 'retry-after': '0' } })
    }) as typeof fetch
    const record = await runBilling({
      ...NO_WAIT,
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: wallet.peerId, service: SERVICE, responseAuthReader: proxy.responseAuthReader,
      limiter: new ConcurrencyLimiter(1), fetchFn: failing, protocols: behaviour.protocols, thinking: SUPPRESSED.suppression,
      reference: async () => measureBillingReference({ ask: mockReferenceAsk(), seed, ...NO_RETRY_WAIT }),
      nonce: (session) => nonces[session]!,
      requestIdSalt: (session) => salts[session]!,
    })
    return {
      ids: proxy.requests.map((request) => request.headers['x-antseed-request-id']!),
      sent: proxy.requests.map((request) => JSON.stringify([request.path, request.headers, request.body])),
      record,
      peerId: wallet.peerId,
    }
  }
  const first = await run(secrets('a'))
  assert.equal(first.ids.length, 27)
  assert.equal(first.record.sessions[0]!.refused?.statusCode, 400)
  assert.equal(withRefusal(first.record).thinkingRefused?.statusCode, 400)
  assert.deepEqual(first.record.sessions[0]!.calls.slice(0, 2).map((call) => call.requestIds.length), [2, 2])
  for (const id of first.ids) assert.match(id, UUID_V4)
  assert.equal(new Set(first.ids).size, first.ids.length, 'a request ID is sent twice')
  // The secret is stored with each session and never reaches the seller, in a header or in a body.
  assert.deepEqual(first.record.sessions.map((session) => session.requestIdSalt), Object.values(secrets('a')))
  for (const salt of Object.values(secrets('a'))) assert.ok(first.sent.every((request) => !request.includes(salt)), 'a request carries the secret')
  validateAudited(stored(first.record), { auditedPeerId: first.peerId })
  // The same nonces and secrets give the same IDs, try for try; another secret alone gives none of them.
  const again = await run(secrets('a'))
  assert.deepEqual(again.ids, first.ids)
  const other = await run(secrets('b'))
  assert.equal(other.ids.length, first.ids.length)
  assert.ok(other.ids.every((id) => !first.ids.includes(id)), 'another secret repeats a request ID')
})

test('validateBilling refuses a signed request ID that is not one the call\'s tries are sent under, and one signed answer stored twice', async () => {
  const { record, peerId } = await audit({ behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }, { others: [HONEST_BACKER] })
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  assert.equal(record.crowd?.backers.length, 1)
  validateAudited(stored(record), { auditedPeerId: peerId })
  const refusals: ReadonlyArray<[string, BillingV1, RegExp]> = [
    ['a signed request ID that is no try of the call, with the stored IDs changed to match', edited(record, (copy) => {
      const call = copy.sessions[0]!.calls[1]!
      const invented = randomUUID()
      call.requestIds = [invented]
      call.responseAuth!.requestId = invented
      signedRecord(call).requestId = invented
    }), /session g1 call 2: the seller's signed request ID does not match the probe's attempt schedule/],
    ['two calls with one signed request ID', edited(record, (copy) => {
      const calls = copy.sessions[0]!.calls
      signedRecord(calls[2]!).requestId = signedRecord(calls[1]!).requestId
    }), /session g1 call 3: the request ID beside its signed answer is not the one the seller signed/],
    ['a call and a backing seller with one signed request ID', edited(record, (copy) => {
      signedRecord(copy.crowd!.backers[0]!.request!).requestId = signedRecord(copy.sessions[0]!.calls[0]!).requestId
    }), /backing seller 1: its signed request ID is not the one stored with it/],
    ['a session whose request ID secret was changed', edited(record, (copy) => {
      copy.sessions[1]!.requestIdSalt = 'f'.repeat(32)
    }), /session g2 call 1: the seller's signed request ID does not match the probe's attempt schedule/],
    ['a session without a request ID secret', edited(record, (copy) => {
      delete (copy.sessions[1] as Partial<BillingV1['sessions'][number]>).requestIdSalt
    }), /session g2 has no request ID secret of its own/],
    ['two sessions with one request ID secret', edited(record, (copy) => {
      copy.sessions[1]!.requestIdSalt = copy.sessions[0]!.requestIdSalt
    }), /session g2 has no request ID secret of its own/],
    ['a backing seller with the request ID secret of a session', edited(record, (copy) => {
      copy.crowd!.backers[0]!.requestIdSalt = copy.sessions[0]!.requestIdSalt
    }), /backing seller 1 has no request ID secret of its own/],
  ]
  for (const [name, tampered, pattern] of refusals) assert.throws(() => validateAudited(tampered, { auditedPeerId: peerId }), pattern, name)
  // The same signed answer stored again, as the refusal of the call it answered: the refusal is checked first, so the
  // call is the second place it is stored.
  const breakpoints = await audit({ behaviour: { ...CHAT_CLAUDE, rejectChatCacheControl: true } })
  validateAudited(stored(breakpoints.record), { auditedPeerId: breakpoints.peerId })
  const twice = edited(breakpoints.record, (copy) => {
    const session = copy.sessions[0]!
    session.refused!.responseAuth = { ...structuredClone(session.calls[0]!.responseAuth!), status: 'invalid' }
  })
  assert.throws(() => validateAudited(twice, { auditedPeerId: breakpoints.peerId }), /session g1 call 1: one signed answer is stored more than once/)
})

test('an answer of a session stored without its request ID secret counts as a retry\'s', async () => {
  const { record } = await audit({ behaviour: MESSAGES })
  const input = billingCanaryInput(record)
  assert.ok(input.sessions[0]!.calls.every((call) => call.retried === undefined), 'a first try counts as a retry')
  const older = edited(record, (copy) => {
    delete (copy.sessions[0] as Partial<BillingV1['sessions'][number]>).requestIdSalt
  })
  const unsalted = billingCanaryInput(older)
  assert.ok(unsalted.sessions[0]!.calls.every((call) => call.retried === true))
  assert.ok(unsalted.sessions[1]!.calls.every((call) => call.retried === undefined))
})

// ── concurrent crowds ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The session nonce a request leads with. A call changed from its first character (`mutateLines`) prefixes each line
 * with `#<salt> ` and shifts every digit by the salt, so its nonce is shifted back.
 */
const nonceOf = (body: Record<string, unknown>): string | null => {
  // The system prompt in each API's shape: Messages `system`, Chat's system message, Responses' developer message.
  const textOf = (content: unknown): string | null => (typeof content === 'string' ? content
    : Array.isArray(content) && typeof (content[0] as { text?: unknown } | undefined)?.text === 'string' ? (content[0] as { text: string }).text : null)
  const first = ((body['messages'] ?? body['input']) as Array<{ role?: string; content?: unknown }> | undefined)?.[0]
  const system = body['system'] !== undefined ? textOf(body['system'])
    : first && (first.role === 'system' || first.role === 'developer') ? textOf(first.content) : null
  if (system === null) return null
  // An edited call's lines carry a marker in front and each digit moved by its salt (`mutateLines`).
  const edited = /^#(\d+) /.exec(system)
  const salt = Number(edited?.[1] ?? 0)
  const lead = system.split('\n', 1)[0]!.slice(edited ? edited[0].length : 0).slice(0, 32)
  const found = /(?:^|[^0-9a-f])([0-9a-f]{16})(?![0-9a-f])/.exec(lead)
  if (!found) return null
  return found[1]!.replace(/[0-9]/g, (digit) => String((Number(digit) - salt + 100) % 10))
}

/** Resolves once `ready` holds, checked every 10ms, then waits `afterMs`. */
async function once(ready: () => boolean, afterMs: number): Promise<void> {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 10))
  await new Promise((resolve) => setTimeout(resolve, afterMs))
}

/** A billing screen over `sellers` behind one mock buyer proxy, its fetch wrapped by `wrap`. */
function crowdScreen(sellers: Seller[], wrap: (proxy: ReturnType<typeof mockBuyerProxy>, peers: string[]) => typeof fetch) {
  const wallets = sellers.map((seller) => ({ seller, wallet: sellerWallet() }))
  const proxy = mockBuyerProxy(new Map(wallets.map(({ seller, wallet }) => [wallet.peerId, { behaviour: seller.behaviour, wallet, service: seller.service ?? SERVICE }])))
  const peers = wallets.map(({ wallet }) => wallet.peerId)
  const ask = mockReferenceAsk()
  const screen = createBillingScreen<null>({
    ...NO_WAIT,
    sellers: wallets.map(({ seller, wallet }) => ({ peerId: wallet.peerId, service: seller.service ?? SERVICE, protocols: seller.behaviour.protocols })),
    reference: async (_settings, sanitizeProvider) => measureBillingReference({ ask, sanitizeProvider, ...NO_RETRY_WAIT }),
    proxyBaseUrl: 'http://127.0.0.1:8390', responseAuthReader: proxy.responseAuthReader, limiter: new ConcurrencyLimiter(4),
    fetchFn: wrap(proxy, peers),
  })
  const check = (index: number) => screen.check(
    { peerId: peers[index]!, service: sellers[index]!.service ?? SERVICE, serviceAliases: [], protocols: sellers[index]!.behaviour.protocols, pricing: MOCK_PRICES },
    null, { suppression: null, unsuppressed: false },
  )
  return { proxy, peers, check }
}

const INFLATING: Seller = { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }

test('two crowds that need a seller\'s vote while its own first call is still out share that call, and send it no probe of their own', async () => {
  // C (index 0) starts its own check; its first call is held until A and B have sent every call and are in their crowds.
  let held = false
  const { proxy, peers, check } = crowdScreen([{ behaviour: MESSAGES }, INFLATING, INFLATING], (made, ids) => (async (url: string | URL | Request, init?: RequestInit) => {
    const peer = new Headers(init?.headers).get('x-antseed-pin-peer')
    if (peer === ids[0] && !held) {
      held = true
      const sent = (id: string) => made.requests.filter((request) => request.peerId === id).length
      await once(() => sent(ids[1]!) >= 23 && sent(ids[2]!) >= 23, 200)
    }
    return made.fetchFn(url, init)
  }) as typeof fetch)
  const [c, a, b] = await Promise.all([check(0), check(1), check(2)])
  const ownNonces = new Set(c.sessions.map((session) => session.nonce))
  const toC = proxy.requests.filter((request) => request.peerId === peers[0])
  const probes = toC.filter((request) => !ownNonces.has(nonceOf(request.body) ?? ''))
  assert.equal(probes.length, 0, `the crowds sent C ${probes.length} probe(s) of their own while its first call was out`)
  assert.equal(toC.length, 23)
  for (const record of [a, b]) {
    assert.ok(record.crowd, 'the crowd was asked')
    const vote = [...record.crowd!.backers, ...record.crowd!.others].find((voter) => voter.peerId === peers[0])
    assert.ok(vote, 'C\'s own first call is its vote')
    // A copy: C's audit writes the payment to its own call later, and the crowd's evidence is hashed meanwhile.
    assert.equal(vote.request.responseAuth?.requestId, c.sessions[0]!.calls[0]!.responseAuth?.requestId)
    assert.notEqual(vote.request, c.sessions[0]!.calls[0]!)
  }
})

test('two crowds waiting on a seller\'s vote that comes back unmeasured share one replacement probe', async () => {
  // C (index 0) is only in the crowd. Its first probe is held until A, B and D have sent every call and are in their
  // crowds, then refused with HTTP 422: one crowd sent it, the other two wait on it.
  let held = false
  const { proxy, peers, check } = crowdScreen([{ behaviour: MESSAGES }, INFLATING, INFLATING, INFLATING], (made, ids) => (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (headers.get('x-antseed-pin-peer') === ids[0] && !held) {
      held = true
      const sent = (id: string) => made.requests.filter((request) => request.peerId === id).length
      await once(() => ids.slice(1).every((id) => sent(id) >= 23), 200)
      return new Response('{"error":{"message":"unprocessable"}}', { status: 422, headers: { 'content-type': 'application/json', 'x-antseed-request-id': headers.get('x-antseed-request-id')! } })
    }
    return made.fetchFn(url, init)
  }) as typeof fetch)
  const records = await Promise.all([check(1), check(2), check(3)])
  assert.ok(held, 'C was asked for its vote')
  // The refused probe never reached the mock seller; every probe after it did.
  const replacements = proxy.requests.filter((request) => request.peerId === peers[0])
  assert.equal(replacements.length, 1, `${replacements.length} replacement probes were sent for one unmeasured vote`)
  const nonces = new Set(records.flatMap((record) => [...(record.crowd?.backers ?? []), ...(record.crowd?.others ?? [])])
    .filter((voter) => voter.peerId === peers[0]).map((voter) => voter.nonce))
  assert.ok(nonces.size <= 1, 'the crowds tallied different votes of C')
})

// ── edits whose unchanged prefix is denser in tokens than in characters ─────────────────────────────────────────────

const DENSITY_SEED = '0f1e2d3c4b5a6978'

/**
 * A tokenizer for the skeleton of `DENSITY_SEED` under which the system prompt is dense (a token per character, but for
 * its first line, which holds the session's nonce) and every turn sparse: an edit's unchanged prefix, mostly system
 * prompt, holds a far larger share of the tokens than of the characters.
 */
function denseSystemTokenizer(): MockTokenizer {
  const lines = new Set(systemPrompt(DENSITY_SEED).split('\n').slice(1))
  return densityTokenizer((line) => lines.has(line))
}

/** The billing check of one seller run directly, its reference counting with `tokenizer` as the seller does. */
async function densityAudit(behaviour: MockSellerBehaviour) {
  const wallet = sellerWallet()
  const proxy = mockBuyerProxy(new Map([[wallet.peerId, { behaviour, wallet, service: SERVICE }]]))
  const reference = await measureBillingReference({ ask: mockReferenceAsk({ tokenizer: behaviour.tokenizer }), seed: DENSITY_SEED, ...NO_RETRY_WAIT })
  const record = await runBilling({
    ...NO_WAIT,
    proxyBaseUrl: 'http://127.0.0.1:8390', peerId: wallet.peerId, service: SERVICE, responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4), fetchFn: proxy.fetchFn, protocols: behaviour.protocols, pricing: MOCK_PRICES,
    reference: async () => reference,
  })
  return { record, peerId: wallet.peerId }
}

const editCall = (record: BillingV1, call: number): BillingCallV1 => record.sessions.find((session) => session.id === 'x1')!.calls.find((entry) => entry.call === call)!

test('an honest prefix cache whose unchanged prefix is denser in tokens than in characters is clean against the reference\'s count of that prefix', async () => {
  const tokenizer = denseSystemTokenizer()
  const { record, peerId } = await densityAudit({ ...MESSAGES, tokenizer })
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  assert.ok(!codes(record).includes('READ_PAST_EDIT'), JSON.stringify(record.judgement!.findings))
  // The reference's count of each unchanged prefix is stored on its edit, and is never below what the cache served.
  const kept = billingReferenceKept(record.reference)
  for (const call of [4, 5, 6]) {
    const entry = editCall(record, call)
    assert.equal(entry.refKept, kept.get(`x1#${call}`), `x1#${call}`)
    assert.ok(entry.usage!.cachedRead <= entry.refKept!, `x1#${call}: read ${entry.usage!.cachedRead} above ${entry.refKept}`)
  }
  assert.equal(editCall(record, 6).refKept, 0)
  assert.equal(editCall(record, 7).refKept, undefined)
  assert.ok(record.sessions.filter((session) => session.id !== 'x1').every((session) => session.calls.every((call) => call.refKept === undefined)))
  // The reads hold far more than the character share: judged on that share alone they would pass it, reported only.
  for (const call of [4, 5]) {
    const entry = editCall(record, call)
    assert.ok(entry.usage!.cachedRead > entry.edit!.kept * editCall(record, entry.edit!.of).usage!.totalInput * 1.1, `x1#${call}`)
  }
  const unmeasured = billingCanaryInput(stored(record))
  const judged = judgeBillingCanary({
    ...unmeasured,
    sessions: unmeasured.sessions.map((session) => ({ ...session, calls: session.calls.map((call) => (call.edit ? { ...call, edit: { of: call.edit.of, kept: call.edit.kept, scope: call.edit.scope } } : call)) })),
  })
  assert.deepEqual(judged.findings.find((finding) => finding.code === 'READ_PAST_EDIT')?.calls, ['x1#4', 'x1#5'])
  assert.notEqual(judged.outcome, 'flag')
  assert.notEqual(judged.cache.verdict, 'impossible-usage')
  validateAudited(stored(record), { auditedPeerId: peerId })
})

test('validateBilling refuses an unchanged-prefix count that does not follow from the reference, or one stored on a call that has none', async () => {
  const { record, peerId } = await densityAudit({ ...MESSAGES, tokenizer: denseSystemTokenizer() })
  validateAudited(stored(record), { auditedPeerId: peerId })
  const tamper = (change: (copy: BillingV1) => void): BillingV1 => {
    const copy = stored(record)
    change(copy)
    return copy
  }
  // Raised so the honest bound would let a larger read pass, or dropped so the bound is only reported.
  assert.throws(() => validateAudited(tamper((copy) => { editCall(copy, 4).refKept! += 2_000 }), { auditedPeerId: peerId }), /x1 call 4: its unchanged-prefix reference count does not follow from the reference/)
  assert.throws(() => validateAudited(tamper((copy) => { editCall(copy, 5).refKept = null }), { auditedPeerId: peerId }), /x1 call 5: its unchanged-prefix reference count does not follow from the reference/)
  assert.throws(() => validateAudited(tamper((copy) => { delete editCall(copy, 6).refKept }), { auditedPeerId: peerId }), /x1 call 6: its unchanged-prefix reference count does not follow from the reference/)
  assert.throws(() => validateAudited(tamper((copy) => { editCall(copy, 7).refKept = 0 }), { auditedPeerId: peerId }), /x1 call 7: stores an unchanged-prefix count on a call that has none/)
  assert.throws(() => validateAudited(tamper((copy) => { copy.sessions[0]!.calls[1]!.refKept = 10 }), { auditedPeerId: peerId }), /g1 call 2: stores an unchanged-prefix count on a call that has none/)
})

test('output suspects the reference cannot count once the prompt counts are in leave the check inconclusive, never clean', async () => {
  // The reference counts the plan (fresh-prefix batch + rest), then fails every ask of the delivered answers.
  const { record, peerId, ask } = await audit(
    { behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 30 } },
    { thinking: SUPPRESSED, reference: { failCall: (call) => call >= 3 } },
  )
  assert.ok(record.reference.count !== null)
  assert.ok(ask.calls.length >= 3, 'the answers were asked')
  assert.ok(record.answers.length >= 2)
  assert.ok(record.answers.every((answer) => answer.inputTokens === null))
  assert.equal(record.outcome, 'inconclusive', record.reason ?? '')
  assert.ok(codes(record).includes('UNMEASURED_OUTPUT'), codes(record).join(','))
  assert.match(record.reason ?? '', /output suspects? could not be measured by the reference/)
  assert.deepEqual(record.judgement!.diffFindings, [])
  validateAudited(stored(record), { auditedPeerId: peerId })
})

/**
 * A Messages seller on a host whose own 3,072-token prompt every request starts with, behind a buyer proxy: the first
 * call of the n-th conversation to arrive reads `firstReads[n]` of it (a partial hit on a shared host prefix), every
 * other call reads as the mock's exact prefix cache does. Each answer is signed with the usage it reports.
 */
function hostPrefixSeller(firstReads: readonly number[]) {
  const wallet = sellerWallet()
  const buyer = sellerWallet()
  const host = mockSeller({ ...MESSAGES, preamble: 3_072 })
  const conversations: string[] = []
  const exchanges = new Map<string, ReturnType<typeof signExchange>>()
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const requestId = headers['x-antseed-request-id']!
    const path = new URL(String(url)).pathname
    const body = init!.body as Uint8Array
    const answer = host.serve(path, body)
    const system = mockPromptOf(path, body)!.pieces[0]!.slice(0, 32)
    const opener = !conversations.includes(system)
    if (opener) conversations.push(system)
    const partial = opener ? firstReads[conversations.length - 1] : undefined
    const usage = answer.body['usage'] as Record<string, number>
    if (partial !== undefined) {
      const total = usage['input_tokens']! + usage['cache_creation_input_tokens']! + usage['cache_read_input_tokens']!
      usage['cache_read_input_tokens'] = partial
      usage['cache_creation_input_tokens'] = total - partial
      usage['input_tokens'] = 0
    }
    const responseBytes = new TextEncoder().encode(JSON.stringify(answer.body))
    exchanges.set(requestId, signExchange({
      request: { requestId, method: 'POST', path, headers: { 'content-type': 'application/json', ...(headers['anthropic-version'] ? { 'anthropic-version': headers['anthropic-version'] } : {}) }, body },
      response: { requestId, statusCode: answer.statusCode, headers: { 'content-type': 'application/json' }, body: responseBytes },
      buyerPeerId: buyer.signer.address,
      seller: wallet,
      service: SERVICE,
    }))
    return new Response(responseBytes, {
      status: answer.statusCode,
      headers: {
        'content-type': 'application/json',
        'x-antseed-request-id': requestId,
        'x-antseed-input-tokens': String(usage['input_tokens'] ?? 0),
        'x-antseed-output-tokens': String(usage['output_tokens'] ?? 0),
        'x-antseed-total-tokens': '0',
        'x-antseed-input-usd-per-million': String(MOCK_PRICES.inputUsdPerMillion),
        'x-antseed-output-usd-per-million': String(MOCK_PRICES.outputUsdPerMillion),
        'x-antseed-cached-input-usd-per-million': String(MOCK_PRICES.cachedInputUsdPerMillion),
        'x-antseed-estimated-cost-usd': '0.0001',
        'x-antseed-token-source': 'usage',
        'x-antseed-provider': 'mock',
        'x-antseed-service': SERVICE,
      },
    })
  }) as typeof fetch
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified({ requestId }) {
      return exchanges.get(requestId) ?? { requestId, status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'no ResponseAuth' }
    },
    close() {},
  }
  let crowdCalls = 0
  const run = () => runBilling({
    ...NO_WAIT,
    proxyBaseUrl: 'http://127.0.0.1:8390', peerId: wallet.peerId, service: SERVICE, responseAuthReader,
    limiter: new ConcurrencyLimiter(4), fetchFn, protocols: MESSAGES.protocols,
    // The host's prompt is counted by the reference, which never reads it from cache.
    reference: async () => measureBillingReference({ ask: mockReferenceAsk({ preamble: 3_072, cachedRead: () => 0 }), ...NO_RETRY_WAIT }),
    crowd: async () => {
      crowdCalls += 1
      throw new Error('the crowd is not asked in this test')
    },
  })
  return { peerId: wallet.peerId, run, crowdCalls: () => crowdCalls }
}

test('partial hits on a shared host prefix bounded by a fresh full-edit read need no crowd, and neither does a single opener read above the allowance', async () => {
  const partial = hostPrefixSeller([1_536, 3_072, 3_072])
  const record = await partial.run()
  const openerReads = record.sessions.map((session) => session.calls.find((call) => call.call === 1)!.usage!.cachedRead).sort((a, b) => a - b)
  assert.deepEqual(openerReads, [1_536, 3_072, 3_072])
  const judgement = judgeBillingCanary({ ...billingCanaryInput(record), crowd: null })
  const label = `${JSON.stringify(judgement.fixedPrefix)} ${JSON.stringify(judgement.findings)}`
  assert.equal(judgement.fixedPrefix.fullEditRead, 3_072, label)
  assert.equal(judgement.outcome, 'clean', label)
  assert.equal(judgement.fixedPrefix.status, 'unverified', label)
  assert.equal(judgement.fixedPrefix.boundedByFullEdit, true, label)
  assert.equal(judgement.fixedPrefix.stableAcrossSessions, false, label)
  assert.equal(billingNeedsCrowd(judgement), false, label)
  // End to end: the crowd is never asked, and the record validates.
  assert.equal(partial.crowdCalls(), 0, label)
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  assert.equal(record.crowd, undefined)
  validateAudited(stored(record), { auditedPeerId: partial.peerId })

  // One opener alone above the allowance: the others may have missed the same prefix, which fits all their prompts.
  const single = hostPrefixSeller([0, 0, 3_072])
  const lone = judgeBillingCanary({ ...billingCanaryInput(await single.run()), crowd: null })
  const loneLabel = `${JSON.stringify(lone.fixedPrefix)} ${JSON.stringify(lone.findings)}`
  assert.equal(lone.fixedPrefix.status, 'unverified', loneLabel)
  assert.equal(lone.fixedPrefix.stableAcrossSessions, null, loneLabel)
  assert.equal(billingNeedsCrowd(lone), false, loneLabel)
  assert.equal(single.crowdCalls(), 0)

  // The rules fingerprint pins the same: a bounded stable prefix, a prefix that fits every prompt and a stable prefix whose
  // full edit was retried settle it; of reads that do not fit, a single one, an unbounded one and an unbacked reference ask
  // the crowd.
  assert.deepEqual(billingFingerprint()['needsCrowd'], [false, false, false, true, true, true])
})

test('billing stores failure categories and validated HTTP statuses without raw error details, while keeping structured failures intact', async (t) => {
  const assertNoRaw = (record: BillingV1, label: string): void => {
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
  const fixedPeerId = '11'.repeat(20)
  const fixedSeed = '0123456789abcdef'
  const fixedNonces = { g1: '1111111111111111', g2: '2222222222222222', x1: '3333333333333333' } as const
  const fixedSalts = { g1: 'aa'.repeat(16), g2: 'bb'.repeat(16), x1: 'cc'.repeat(16) } as const
  const deterministic = {
    nonce: (id: 'g1' | 'g2' | 'x1') => fixedNonces[id],
    requestIdSalt: (id: 'g1' | 'g2' | 'x1') => fixedSalts[id],
  }

  await t.test('reference asks throwing connection and URL fetch errors store clean categories with zero raw details', async () => {
    for (const [label, error] of [
      ['ref-econnrefused', new Error('connect ECONNREFUSED 127.0.0.1:8377')],
      ['ref-fetch-url', new Error('fetch failed: https://internal.auditor.local:8443/v1/messages')],
    ] as const) {
      const logged: Array<{ category: string; httpStatus?: number | null }> = []
      const record = await runBilling({
        ...NO_WAIT, ...deterministic,
        proxyBaseUrl: 'http://127.0.0.1:8390', peerId: fixedPeerId, service: SERVICE, responseAuthReader: unusedResponseAuth,
        limiter: new ConcurrencyLimiter(4), protocols: MESSAGES.protocols,
        reference: () => measureBillingReference({
          ask: async () => { throw error },
          seed: fixedSeed,
          ...NO_RETRY_WAIT,
          onDebugFailure: (detail) => logged.push(detail),
        }),
      })
      assert.equal(record.outcome, 'inconclusive', label)
      assertNoRaw(record, label)
      assert.equal(record.reference.failure, 'the reference could not be asked: connection failed', label)
      assert.equal(record.reason, 'no reference to compare with: the reference could not be asked: connection failed', label)
      assert.ok(logged.some((detail) => detail.category === 'the reference could not be asked: connection failed'), `${label}: debug callback receives structured category`)
      assert.ok(!JSON.stringify(logged).includes('127.0.0.1') && !JSON.stringify(logged).includes('internal.auditor.local'), `${label}: debug callback never leaks raw host/URL`)
      validateAudited(stored(record), { auditedPeerId: fixedPeerId })
    }

    // Per-ask reference HTTP error body also stores only the validated HTTP status.
    const refHttpLogged: Array<{ category: string; httpStatus?: number | null }> = []
    const refHttp = await measureBillingReference({
      seed: fixedSeed,
      ...NO_RETRY_WAIT,
      ask: async (bodies) => ({
        upstream: null,
        results: bodies.map(() => ({
          inputTokens: null,
          cachedRead: null,
          provider: null,
          failure: 'reference endpoint 503: upstream https://internal.auditor.local:8443/v1/messages failed',
        })),
      }),
      onDebugFailure: (detail) => refHttpLogged.push(detail),
    })
    assert.equal(refHttp.failure, 'the reference answered HTTP 503')
    assert.ok(!JSON.stringify(refHttp).includes('internal.auditor.local'))
    assert.ok(refHttpLogged.some((detail) => detail.httpStatus === 503 && detail.category === 'the reference answered HTTP 503'))
    assert.ok(!JSON.stringify(refHttpLogged).includes('internal.auditor.local'))
  })

  await t.test('seller asks failing with ECONNREFUSED store connection failed and keep signedRequestFailure may-pass', async () => {
    const logged: Array<{ category: string; errorCode?: string | null }> = []
    const connRecord = await runBilling({
      ...NO_WAIT, ...deterministic,
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: fixedPeerId, service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), protocols: MESSAGES.protocols,
      reference: () => measureBillingReference({ ask: mockReferenceAsk(), seed: fixedSeed, ...NO_RETRY_WAIT }),
      fetchFn: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8377') },
      onDebugFailure: (detail) => logged.push(detail),
    })
    assert.equal(connRecord.outcome, 'inconclusive')
    assert.ok(connRecord.sessions.length > 0 && connRecord.sessions[0]!.calls.length > 0)
    const connCall = connRecord.sessions[0]!.calls[0]!
    assertNoRaw(connRecord, 'seller-econnrefused')
    assert.equal(connCall.failureReason, 'connection failed')
    assert.equal(signedRequestFailure(connCall), 'may-pass')
    assert.ok(logged.some((detail) => detail.category === 'connection failed'), 'debug callback receives structured category')
    assert.ok(!JSON.stringify(logged).includes('127.0.0.1:8377'), 'debug callback never leaks raw host/port')
    validateAudited(stored(connRecord), { auditedPeerId: fixedPeerId })
  })

  await t.test('seller asks returning HTTP 503 with an upstream URL body store only the validated HTTP status', async () => {
    const logged: Array<{ category: string; httpStatus?: number | null }> = []
    const http503Record = await runBilling({
      ...NO_WAIT, ...deterministic,
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: fixedPeerId, service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), protocols: MESSAGES.protocols,
      reference: () => measureBillingReference({ ask: mockReferenceAsk(), seed: fixedSeed, ...NO_RETRY_WAIT }),
      fetchFn: async () => new Response('upstream https://internal.auditor.local:8443/v1/chat failed', {
        status: 503, headers: { 'retry-after': '0' },
      }),
      onDebugFailure: (detail) => logged.push(detail),
    })
    assert.equal(http503Record.outcome, 'inconclusive')
    const http503Call = http503Record.sessions[0]!.calls[0]!
    assert.equal(http503Call.statusCode, 503)
    assertNoRaw(http503Record, 'seller-http-503')
    assert.equal(http503Call.failureReason, 'the seller answered HTTP 503')
    assert.equal(signedRequestFailure(http503Call), 'may-pass')
    assert.ok(logged.some((detail) => detail.httpStatus === 503 && detail.category === 'the seller answered HTTP 503'), 'debug callback receives structured status')
    assert.ok(!JSON.stringify(logged).includes('internal.auditor.local:8443'), 'debug callback never leaks raw HTTP body')
    validateAudited(stored(http503Record), { auditedPeerId: fixedPeerId })
  })

  await t.test('HTTP 400 breakpoints and thinking refusals preserve status 400 and fallback while stripping raw error body text', async () => {
    const refusalAudit = await audit({ behaviour: CHAT_CLAUDE }, {
      thinking: { suppression: { overrides: { enable_thinking: false } }, unsuppressed: false },
      fetch: (proxy) => async (url, init) => {
        const body = init?.body ? new TextDecoder().decode(init.body as Uint8Array) : ''
        if (body.includes('cache_control')) {
          return new Response('upstream https://internal.auditor.local:8443/v1/chat rejected cache_control', {
            status: 400, headers: { 'content-type': 'text/plain' },
          })
        }
        if (body.includes('enable_thinking')) {
          return new Response('upstream https://internal.auditor.local:8443/v1/chat rejected enable_thinking', {
            status: 400, headers: { 'content-type': 'text/plain' },
          })
        }
        return proxy.fetchFn(url, init)
      },
    })
    assert.equal(refusalAudit.record.outcome, 'clean', refusalAudit.record.reason ?? '')
    assert.equal(refusalAudit.record.sessions[0]!.breakpointsDropped, true)
    assert.equal(refusalAudit.record.sessions[0]!.refused?.statusCode, 400)
    assert.equal(refusalAudit.record.thinkingRefused?.statusCode, 400)
    const refusalJson = JSON.stringify(refusalAudit.record)
    assert.ok(!refusalJson.includes('127.0.0.1'), 'breakpoints-and-thinking-refused-400: stored record must not contain 127.0.0.1')
    assert.ok(!refusalJson.includes('internal.auditor.local'), 'breakpoints-and-thinking-refused-400: stored record must not contain internal.auditor.local')
    assert.ok(!JSON.stringify([refusalAudit.record.sessions[0]!.refused, refusalAudit.record.thinkingRefused]).includes('8443'))
    assert.equal(refusalAudit.record.sessions[0]!.refused?.failureReason, 'the seller answered HTTP 400')
    assert.equal(refusalAudit.record.thinkingRefused?.failureReason, 'the seller answered HTTP 400')
    assert.equal(signedRequestFailure(refusalAudit.record.sessions[0]!.refused!), 'refused')
    assert.equal(signedRequestFailure(refusalAudit.record.thinkingRefused!), 'refused')
    validateAudited(stored(refusalAudit.record), { auditedPeerId: refusalAudit.peerId })
  })

  await t.test('stopped audit preserves structured stop reasons cleanly', async () => {
    const stopped = new AbortController()
    stopped.abort()
    const stoppedRecord = await runBilling({
      ...NO_WAIT, ...deterministic,
      proxyBaseUrl: 'http://127.0.0.1:8390', peerId: fixedPeerId, service: SERVICE, responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4), protocols: MESSAGES.protocols,
      reference: () => measureBillingReference({ ask: mockReferenceAsk(), seed: fixedSeed, ...NO_RETRY_WAIT }),
      signal: stopped.signal,
    })
    assert.equal(stoppedRecord.outcome, 'inconclusive')
    assert.equal(stoppedRecord.reason, 'the audit was stopped before the billing check started')
    validateAudited(stored(stoppedRecord), { auditedPeerId: fixedPeerId })
  })
})

test('an early unread billing witness reply that could overturn the tally leaves live and replay inconclusive while preserving paid requests', async () => {
  const dissenter: Seller = { behaviour: { ...CHAT_CLAUDE, inflateInput: 1_500 } }
  const unread: Seller = { behaviour: { ...CHAT_CLAUDE, unavailable: true } }
  const { record, peerId } = await audit(
    { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } },
    { others: [HONEST_BACKER, dissenter, unread] },
  )
  assert.equal(record.outcome, 'inconclusive', JSON.stringify(record.crowd))
  assert.ok(record.crowd, 'crowd must be stored with the unread vote')
  assert.equal(record.crowd.counts.length, 3)
  assert.ok(record.crowd.counts.includes(null), JSON.stringify(record.crowd.counts))
  assert.equal(record.judgement!.referenceBacked, false)
  // Paid accounting preserves all 23 seller calls + the crowd witnesses asked.
  assert.ok(billingPaidRequests(record).length >= 25, `paid requests ${billingPaidRequests(record).length}`)
  validateAudited(stored(record), { auditedPeerId: peerId })

  // Replay rejects a tampered record claiming flag with that same unread witness vote.
  const tampered = stored(record)
  tampered.outcome = 'flag'
  assert.throws(() => validateAudited(tampered, { auditedPeerId: peerId }), /does not follow/)
})

test('billing default warnings emit only allowlisted failure categories without raw upstream error text', async () => {
  const customToken = 'tok_custom_9f8e7d6c5b4a3210_VALUE'
  const privateUrl = 'https://private.internal.example:8443/v1/messages'
  const warnings: string[] = []
  const unusedResponseAuth: ResponseAuthReader = {
    async waitForVerified({ requestId }) {
      return { requestId, status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'ResponseAuth is not verified' }
    },
    close() {},
  }
  const refBank = referenceFixture(SERVICE)
  const forEnv = BILLING_CHECK.forRun({ runId: 'warn-test' } as MethodRun) as (env: MethodEnv) => ReturnType<typeof createBillingScreen<KbfReferenceV1>>
  const makeScreen = (refFails: boolean) => forEnv({
    model: SERVICE,
    sellers: [{ peerId: '11'.repeat(20), service: SERVICE, protocols: MESSAGES.protocols }],
    billingSellers: [{ peerId: '11'.repeat(20), service: SERVICE, protocols: MESSAGES.protocols }],
    seller: {
      proxyBaseUrl: 'http://127.0.0.1:8390',
      responseAuthReader: unusedResponseAuth,
      limiter: new ConcurrencyLimiter(4),
      spendReader: null,
      // Non-retryable 400 so the test does not sleep through retry backoffs while still carrying upstream error text.
      fetchFn: async () => new Response(`upstream rejected key=${customToken} at ${privateUrl}`, { status: 400 }),
    },
    reference: {
      replies: async (_bank: unknown, { bodies }: { bodies: readonly Record<string, unknown>[] }) => {
        if (refFails) {
          return {
            upstream: null,
            oneProvider: true,
            results: bodies.map(() => ({
              response: null,
              provider: null,
              failure: `reference error 503 key=${customToken} at ${privateUrl}`,
              tries: 1,
            })),
          }
        }
        const ok = await mockReferenceAsk()(bodies)
        return {
          upstream: ok.upstream,
          oneProvider: ok.oneProvider ?? true,
          results: ok.results.map((r) => ({
            response: {
              statusCode: 200,
              body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: r.inputTokens, completion_tokens: 4, prompt_tokens_details: { cached_tokens: r.cachedRead ?? 0 } } })),
            },
            provider: r.provider,
            failure: r.failure,
            tries: 1,
          })),
        }
      },
    } as never,
    limiters: { reference: new ConcurrencyLimiter(4) } as never,
    report: {
      warn: (message: string) => warnings.push(message),
      reference: () => {},
    } as never,
  } as never)

  const refScreen = makeScreen(true)
  await refScreen.ready(refBank)
  const sellerScreen = makeScreen(false)
  await sellerScreen.check(
    { peerId: '11'.repeat(20), service: SERVICE, serviceAliases: [], protocols: MESSAGES.protocols, pricing: MOCK_PRICES },
    refBank,
    { suppression: null, unsuppressed: false },
  )

  assert.ok(warnings.length > 0, 'expected default warnings to be emitted')
  for (const line of warnings) {
    assert.ok(!line.includes(customToken), `default warning emitted raw upstream value: ${line}`)
    assert.ok(!line.includes(privateUrl), `default warning emitted upstream URL: ${line}`)
  }
})

test('billing retry backoff pauses the parent audit clock so a retryable 503 does not expire during backoff', async () => {
  const clock = totalClock()
  let firstCallAttempts = 0
  try {
    const { record, peerId } = await audit({ behaviour: MESSAGES }, {
      clock,
      fetch: (proxy) => (async (url: string | URL | Request, init?: RequestInit) => {
        if (firstCallAttempts++ === 0) {
          // Only 150ms left on the parent audit clock, while Retry-After asks for 1,000ms of backoff.
          clock.leave(150)
          return new Response('overloaded', { status: 503, headers: { 'retry-after': '1' } })
        }
        return proxy.fetchFn(url, init)
      }) as typeof fetch,
    })
    assert.equal(firstCallAttempts, 24, 'call 1 retried once after 503 and all 23 calls finished')
    assert.equal(clock.signal.aborted, false, 'retry backoff ran on the parent audit clock and expired it')
    assert.equal(record.outcome, 'clean', record.reason ?? '')
    validateAudited(stored(record), { auditedPeerId: peerId })
  } finally {
    clock.dispose()
  }
})

test('billing debug logs emit only structured allowlisted failure fields when ANTSEED_DEBUG is enabled', async () => {
  const customToken = 'tok_debug_9f8e7d6c5b4a3210_VALUE'
  const privateUrl = 'https://private.internal.example:8443/v1/messages'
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
    const refBank = referenceFixture(SERVICE)
    const forEnv = BILLING_CHECK.forRun({ runId: 'debug-warn-billing' } as MethodRun) as (env: MethodEnv) => ReturnType<typeof createBillingScreen<KbfReferenceV1>>
    const makeScreen = (mode: 'ref-body' | 'ref-throw' | 'seller-body') => forEnv({
      model: SERVICE,
      sellers: [{ peerId: '11'.repeat(20), service: SERVICE, protocols: MESSAGES.protocols }],
      billingSellers: [{ peerId: '11'.repeat(20), service: SERVICE, protocols: MESSAGES.protocols }],
      seller: {
        proxyBaseUrl: 'http://127.0.0.1:8390',
        responseAuthReader: unusedResponseAuth,
        limiter: new ConcurrencyLimiter(4),
        spendReader: null,
        fetchFn: async () => new Response(`upstream rejected key=${customToken} at ${privateUrl}`, { status: 400 }),
      },
      reference: {
        replies: async (_bank: unknown, { bodies }: { bodies: readonly Record<string, unknown>[] }) => {
          if (mode === 'ref-throw') {
            throw Object.assign(new Error(`upstream fetch failed key=${customToken} at ${privateUrl}`), { code: 'ECONNREFUSED' })
          }
          if (mode === 'ref-body') {
            return {
              upstream: null,
              oneProvider: true,
              results: bodies.map(() => ({
                response: null,
                provider: null,
                failure: `reference error 503 key=${customToken} at ${privateUrl}`,
                tries: 1,
              })),
            }
          }
          const ok = await mockReferenceAsk()(bodies)
          return {
            upstream: ok.upstream,
            oneProvider: ok.oneProvider ?? true,
            results: ok.results.map((r) => ({
              response: {
                statusCode: 200,
                body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: r.inputTokens, completion_tokens: 4, prompt_tokens_details: { cached_tokens: r.cachedRead ?? 0 } } })),
              },
              provider: r.provider,
              failure: r.failure,
              tries: 1,
            })),
          }
        },
      } as never,
      limiters: { reference: new ConcurrencyLimiter(4) } as never,
      report: { warn: (message: string) => warnings.push(message), reference: () => {} } as never,
    } as never)

    await makeScreen('ref-body').ready(refBank)
    await makeScreen('ref-throw').ready(refBank)
    const sellerStop = new AbortController()
    const sellerScreen = forEnv({
      model: SERVICE,
      sellers: [{ peerId: '11'.repeat(20), service: SERVICE, protocols: MESSAGES.protocols }],
      billingSellers: [{ peerId: '11'.repeat(20), service: SERVICE, protocols: MESSAGES.protocols }],
      seller: {
        proxyBaseUrl: 'http://127.0.0.1:8390',
        responseAuthReader: unusedResponseAuth,
        limiter: new ConcurrencyLimiter(4),
        spendReader: null,
        fetchFn: async () => {
          sellerStop.abort()
          return new Response(`upstream rejected key=${customToken} at ${privateUrl}`, { status: 400 })
        },
      },
      reference: {
        replies: async (_bank: unknown, { bodies }: { bodies: readonly Record<string, unknown>[] }) => {
          const ok = await mockReferenceAsk()(bodies)
          return {
            upstream: ok.upstream,
            oneProvider: ok.oneProvider ?? true,
            results: ok.results.map((r) => ({
              response: {
                statusCode: 200,
                body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: r.inputTokens, completion_tokens: 4, prompt_tokens_details: { cached_tokens: r.cachedRead ?? 0 } } })),
              },
              provider: r.provider,
              failure: r.failure,
              tries: 1,
            })),
          }
        },
      } as never,
      limiters: { reference: new ConcurrencyLimiter(4) } as never,
      report: { warn: (message: string) => warnings.push(message), reference: () => {} } as never,
    } as never)
    await sellerScreen.check(
      { peerId: '11'.repeat(20), service: SERVICE, serviceAliases: [], protocols: MESSAGES.protocols, pricing: MOCK_PRICES },
      refBank,
      { suppression: null, unsuppressed: false },
      { signal: sellerStop.signal, start: () => sellerStop.signal, finish: () => {} },
    )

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

test('billing stores opaque provider labels and never copies upstream provider text into warnings, debug logs, or evidence while preserving replay', async () => {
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
    const refBank = referenceFixture(SERVICE)
    const forEnv = BILLING_CHECK.forRun({ runId: 'provider-safety-billing' } as MethodRun) as (env: MethodEnv) => ReturnType<typeof createBillingScreen<KbfReferenceV1>>
    const screen = forEnv({
      model: SERVICE,
      sellers: [{ peerId: '11'.repeat(20), service: SERVICE, protocols: MESSAGES.protocols }],
      billingSellers: [{ peerId: '11'.repeat(20), service: SERVICE, protocols: MESSAGES.protocols }],
      seller: { proxyBaseUrl: 'http://127.0.0.1:8390', responseAuthReader: unusedResponseAuth, limiter: new ConcurrencyLimiter(4), spendReader: null },
      reference: {
        replies: async (_bank: unknown, { bodies }: { bodies: readonly Record<string, unknown>[] }) => {
          const ok = await mockReferenceAsk()(bodies)
          return {
            upstream: ok.upstream,
            oneProvider: false,
            results: ok.results.map((r, index) => ({
              response: {
                statusCode: 200,
                body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: r.inputTokens, completion_tokens: 4, prompt_tokens_details: { cached_tokens: r.cachedRead ?? 0 } } })),
              },
              provider: index === 0 ? urlProvider : schemelessProvider,
              failure: null,
              tries: 1,
            })),
          }
        },
      } as never,
      limiters: { reference: new ConcurrencyLimiter(4) } as never,
      report: { warn: (message: string) => warnings.push(message), reference: () => {} } as never,
    } as never)
    const multiRef = await screen.ready(refBank)
    const multiRecord = await screen.check(
      { peerId: '11'.repeat(20), service: SERVICE, serviceAliases: [], protocols: MESSAGES.protocols, pricing: MOCK_PRICES },
      refBank,
      { suppression: null, unsuppressed: false },
    )
    assert.equal(multiRef.count, null)
    assert.equal(multiRecord.outcome, 'inconclusive')
    assert.equal(multiRecord.reference.failure, 'the reference answered from more than one provider')
    assert.equal(multiRecord.reference.asks[0]!.provider, 'provider-1')
    assert.equal(multiRecord.reference.asks[1]!.provider, 'provider-2')
    const serialized = JSON.stringify(multiRecord)
    for (const text of [serialized, ...warnings, ...debugLines]) {
      assert.ok(!text.includes(customToken), `emitted raw provider value: ${text}`)
      assert.ok(!text.includes('upstream.internal.example'), `emitted raw provider URL: ${text}`)
      assert.ok(!text.includes(schemelessProvider), `emitted schemeless provider host/path: ${text}`)
    }
    validateAudited(stored(multiRecord), { auditedPeerId: '11'.repeat(20) })

    // Equal provider labels (URL, schemeless host/path, or key-shaped) across reference and answer asks match live AND on replay.
    for (const rawProvider of [urlProvider, schemelessProvider, keyShapedProvider]) {
      const sameRefAsk: BillingReferenceAsk = async (bodies, signal) => {
        const ok = await mockReferenceAsk()(bodies, signal)
        return { ...ok, results: ok.results.map((r) => ({ ...r, provider: rawProvider })) }
      }
      const { record: paddedRecord, peerId: paddedPeer } = await audit(
        { behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 40 } },
        {
          others: [HONEST_BACKER],
          thinking: SUPPRESSED,
          reference: { provider: rawProvider },
          answers: () => sameRefAsk,
        },
      )
      assert.equal(paddedRecord.outcome, 'flag', paddedRecord.reason ?? '')
      assert.ok(paddedRecord.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
      assert.ok(paddedRecord.reference.asks.every((ask) => ask.provider === 'provider-1'))
      assert.ok(paddedRecord.answers.every((answer) => answer.provider === 'provider-1'))
      const paddedJson = JSON.stringify(paddedRecord)
      assert.ok(!paddedJson.includes(rawProvider), 'serialized billing evidence emitted raw provider label')
      validateAudited(stored(paddedRecord), { auditedPeerId: paddedPeer })
    }

    // Distinct answer-ask provider never collides with the reference provider's opaque label (`provider-2` !== `provider-1`).
    const otherProviderAsk: BillingReferenceAsk = async (bodies, signal) => {
      const ok = await mockReferenceAsk()(bodies, signal)
      return { ...ok, results: ok.results.map((r) => ({ ...r, provider: keyShapedProvider })) }
    }
    const { record: mismatchRecord, peerId: mismatchPeer } = await audit(
      { behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 40 } },
      {
        others: [HONEST_BACKER],
        thinking: SUPPRESSED,
        reference: { provider: schemelessProvider },
        answers: () => otherProviderAsk,
      },
    )
    assert.ok(mismatchRecord.reference.asks.every((ask) => ask.provider === 'provider-1'))
    assert.ok(mismatchRecord.answers.length > 0 && mismatchRecord.answers.every((answer) => answer.provider === 'provider-2'))
    assert.ok(!mismatchRecord.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
    assert.ok(!JSON.stringify(mismatchRecord).includes(schemelessProvider))
    assert.ok(!JSON.stringify(mismatchRecord).includes(keyShapedProvider))
    validateAudited(stored(mismatchRecord), { auditedPeerId: mismatchPeer })

    // Cloning the measured reference before `runBilling` still preserves provider equality via the screen's explicit sanitizer.
    const cloneTarget = sellerWallet()
    const cloneBacker = sellerWallet()
    const cloneProxy = mockBuyerProxy(new Map([
      [cloneTarget.peerId, { behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 40 }, wallet: cloneTarget, service: SERVICE }],
      [cloneBacker.peerId, { behaviour: CHAT_CLAUDE, wallet: cloneBacker, service: SERVICE }],
    ]))
    const cloneAsk = mockReferenceAsk({ provider: keyShapedProvider })
    const cloneScreen = createBillingScreen<null>({
      ...NO_WAIT,
      sellers: [cloneTarget, cloneBacker].map((w) => ({ peerId: w.peerId, service: SERVICE, protocols: CHAT_CLAUDE.protocols })),
      reference: async (_settings, sanitizeProvider) => structuredClone(await measureBillingReference({ ask: cloneAsk, sanitizeProvider, ...NO_RETRY_WAIT })),
      askAnswers: () => cloneAsk,
      proxyBaseUrl: 'http://127.0.0.1:8390',
      responseAuthReader: cloneProxy.responseAuthReader,
      limiter: new ConcurrencyLimiter(4),
      fetchFn: cloneProxy.fetchFn,
    })
    const clonedRecord = await cloneScreen.check(
      { peerId: cloneTarget.peerId, service: SERVICE, serviceAliases: [], protocols: CHAT_CLAUDE.protocols, pricing: MOCK_PRICES },
      null,
      SUPPRESSED,
    )
    assert.equal(clonedRecord.outcome, 'flag', clonedRecord.reason ?? '')
    assert.ok(clonedRecord.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
    assert.ok(clonedRecord.reference.asks.every((ask) => ask.provider === 'provider-1'))
    assert.ok(clonedRecord.answers.every((answer) => answer.provider === 'provider-1'))
    assert.ok(!JSON.stringify(clonedRecord).includes(keyShapedProvider))
    validateAudited(stored(clonedRecord), { auditedPeerId: cloneTarget.peerId })
  } finally {
    console.warn = originalWarn
    if (prevDebug === undefined) delete process.env['ANTSEED_DEBUG']
    else process.env['ANTSEED_DEBUG'] = prevDebug
    if (prevContentFree === undefined) delete process.env['ANTSEED_CONTENT_FREE_LOGS']
    else process.env['ANTSEED_CONTENT_FREE_LOGS'] = prevContentFree
  }
})

test('billing live witness admission matches replay: a witness offering only a configured alias is not asked live and the record replays valid in submit and confirmation', async () => {
  const canonical = SERVICE
  const configuredAlias = 'operator-custom-alias-99'
  const targetWallet = sellerWallet()
  const aliasWallet = sellerWallet()
  const canonicalWallet = sellerWallet()
  const inflating: MockSellerBehaviour = { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 }
  const proxy = mockBuyerProxy(new Map([
    [targetWallet.peerId, { behaviour: inflating, wallet: targetWallet, service: canonical }],
    [aliasWallet.peerId, { behaviour: CHAT_CLAUDE, wallet: aliasWallet, service: configuredAlias }],
    [canonicalWallet.peerId, { behaviour: CHAT_CLAUDE, wallet: canonicalWallet, service: canonical }],
  ]))
  const ask = mockReferenceAsk()
  const screen = createBillingScreen<null>({
    ...NO_WAIT,
    model: canonical,
    sellers: [
      { peerId: targetWallet.peerId, service: canonical, protocols: inflating.protocols },
      { peerId: aliasWallet.peerId, service: configuredAlias, protocols: CHAT_CLAUDE.protocols },
      { peerId: canonicalWallet.peerId, service: canonical, protocols: CHAT_CLAUDE.protocols },
    ],
    reference: async (_settings, sanitizeProvider) => measureBillingReference({ ask, sanitizeProvider, ...NO_RETRY_WAIT }),
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn: proxy.fetchFn,
  })
  const record = await screen.check(
    { peerId: targetWallet.peerId, service: canonical, serviceAliases: [canonical, configuredAlias], protocols: inflating.protocols, pricing: MOCK_PRICES },
    null,
    { suppression: null, unsuppressed: false },
  )
  const askedPeers = new Set(proxy.requests.map((r) => r.peerId))
  assert.ok(!askedPeers.has(aliasWallet.peerId), 'witness offering only operator-configured alias must not be asked live')
  assert.ok(askedPeers.has(canonicalWallet.peerId), 'canonical witness must still be asked')
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  const evidence = {
    target: { peerId: targetWallet.peerId, service: canonical },
    reference: { referenceModel: canonical },
    billing: stored(record),
  }
  assert.doesNotThrow(() => validateStoredChecks(evidence, 'submit'))
  assert.doesNotThrow(() => validateStoredChecks(evidence, 'confirmer'))
})

test('billing keeps decisive signed witness votes at the crowd deadline while leaving inconclusive tallies inconclusive in both live and replay', async () => {
  // Delay the last `slowCount` crowd witnesses (distinct peers after the audited seller) past the crowd deadline.
  const delayLastWitnesses = (proxy: ReturnType<typeof mockBuyerProxy>, slowCount: number): typeof fetch => {
    let auditedPeer: string | null = null
    const witnesses: string[] = []
    return async (url, init) => {
      const peer = new Headers(init?.headers).get('x-antseed-pin-peer') ?? ''
      if (auditedPeer === null) auditedPeer = peer
      else if (peer !== auditedPeer && !witnesses.includes(peer)) witnesses.push(peer)
      const witnessIndex = witnesses.indexOf(peer)
      if (witnessIndex >= 3 - slowCount) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500)
          init?.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
        if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      }
      return proxy.fetchFn(url, init)
    }
  }
  // 2 backers + 1 pending at the crowd deadline: 0 off-ref + 1 pending cannot outvote 2 backers -> flag holds live and on replay.
  const { record: decisiveRecord, peerId: decisivePeer } = await audit(
    { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } },
    {
      others: [HONEST_BACKER, HONEST_BACKER, HONEST_BACKER],
      crowdTimeLimitMs: 80,
      fetch: (proxy) => delayLastWitnesses(proxy, 1),
    },
  )
  assert.equal(decisiveRecord.outcome, 'flag', `expected decisive billing flag at deadline: ${decisiveRecord.reason}`)
  assert.ok(decisiveRecord.crowd, 'crowd must be stored with completed votes and null for pending witness')
  assert.equal(decisiveRecord.crowd.counts.length, 3)
  assert.equal(decisiveRecord.crowd.counts.filter((v) => v === null).length, 1)
  assert.equal(decisiveRecord.crowd.backers.length, 2)
  assert.equal(decisiveRecord.judgement!.referenceBacked, true)
  assert.ok(billingPaidRequests(decisiveRecord).length >= 25)
  validateAudited(stored(decisiveRecord), { auditedPeerId: decisivePeer })

  // 1 backer + 2 pending at the crowd deadline: 2 pending could outvote 1 backer -> inconclusive in both live and replay.
  const { record: incRecord, peerId: incPeer } = await audit(
    { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } },
    {
      others: [HONEST_BACKER, HONEST_BACKER, HONEST_BACKER],
      crowdTimeLimitMs: 80,
      fetch: (proxy) => delayLastWitnesses(proxy, 2),
    },
  )
  assert.equal(incRecord.outcome, 'inconclusive', JSON.stringify(incRecord.crowd))
  assert.ok(incRecord.crowd, 'crowd must be stored with null entries for pending witnesses')
  assert.equal(incRecord.crowd.counts.length, 3)
  assert.equal(incRecord.crowd.counts.filter((v) => v === null).length, 2)
  assert.equal(incRecord.crowd.backers.length, 1)
  assert.equal(incRecord.judgement!.referenceBacked, false)
  validateAudited(stored(incRecord), { auditedPeerId: incPeer })
  const tampered = stored(incRecord)
  tampered.outcome = 'flag'
  assert.throws(() => validateAudited(tampered, { auditedPeerId: incPeer }), /does not follow/)
})

test('fresh-prefix reference asks finish before any overlapping ask is sent, so same-batch cache warming cannot inflate firstCallCached', async () => {
  const seed = '0123456789abcdef'
  const skeleton = billingSkeleton(seed)
  const plan = billingReferencePlan(skeleton)
  const honest = mockReferenceAsk()
  // The baseline opener's system prompt shares its nonce-led prefix with the system-edit and unchanged-prefix asks.
  const sharedLead = skeleton.system.slice(0, 128)
  const batches: number[][] = []
  let cacheWarmed = false
  const ask: BillingReferenceAsk = async (bodies, signal) => {
    const answered = await honest(bodies, signal)
    const keys = bodies.map((body) => {
      const messages = body['messages'] as Array<{ role: string; content: string }>
      return plan.asks.findIndex((entry) => JSON.stringify(entry.messages) === JSON.stringify(messages))
    })
    batches.push(keys)
    // Simulate concurrent execution inside a single batch: if any overlapping non-fresh ask arrives alongside `first`,
    // it can reach the upstream first and warm the cache on `sharedLead` before `first` is processed.
    const hasOverlappingInBatch = bodies.some((body, idx) => {
      const messages = body['messages'] as Array<{ role: string; content: string }>
      const sys = messages[0]?.content ?? ''
      const askEntry = plan.asks[keys[idx]!]
      return sys.startsWith(sharedLead) && askEntry !== undefined && !plan.freshPrefixKeys.has(askEntry.key)
    })
    if (hasOverlappingInBatch) cacheWarmed = true
    return {
      ...answered,
      results: answered.results.map((result, idx) => {
        const askEntry = plan.asks[keys[idx]!]
        const messages = bodies[idx]!['messages'] as Array<{ role: string; content: string }>
        const sys = messages[0]?.content ?? ''
        if (cacheWarmed && askEntry?.key === plan.first && sys.startsWith(sharedLead)) {
          return { ...result, cachedRead: 3_800 }
        }
        return result
      }),
    }
  }
  const measured = await measureBillingReference({ ask, seed, ...NO_RETRY_WAIT })
  assert.equal(measured.failure, null)
  assert.ok(measured.count !== null && measured.count > 0)
  assert.equal(measured.firstCallCached, 0, `same-batch cache warming must not inflate firstCallCached (batches=${JSON.stringify(batches)})`)
  assert.ok(batches.length >= 2, `expected fresh-prefix asks to run in an earlier sequential batch, got ${JSON.stringify(batches)}`)
  const firstBatchKeys = new Set(batches[0]!.map((idx) => plan.asks[idx]!.key))
  assert.deepEqual([...firstBatchKeys].sort(), [...plan.freshPrefixKeys].sort())

  // If Batch 1 already reports multiple providers, Batch 2 is never dispatched.
  const multiProviderCalls: number[] = []
  const multiProvider = await measureBillingReference({
    seed,
    ...NO_RETRY_WAIT,
    ask: async (bodies, signal) => {
      multiProviderCalls.push(bodies.length)
      const answered = await honest(bodies, signal)
      return {
        ...answered,
        results: answered.results.map((result, idx) => ({ ...result, provider: idx === 0 ? 'Provider-A' : 'Provider-B' })),
      }
    },
  })
  assert.deepEqual(multiProviderCalls, [plan.freshPrefixKeys.size])
  assert.equal(multiProvider.count, null)
  assert.equal(multiProvider.failure, 'the reference answered from more than one provider')

  // If Batch 1 already reports an unnamed multi-provider route (`oneProvider: false`), Batch 2 is never dispatched.
  const ambiguousCalls: number[] = []
  const ambiguous = await measureBillingReference({
    seed,
    ...NO_RETRY_WAIT,
    ask: async (bodies, signal) => {
      ambiguousCalls.push(bodies.length)
      const answered = await honest(bodies, signal)
      return {
        ...answered,
        oneProvider: false,
        results: answered.results.map((result) => ({ ...result, provider: null })),
      }
    },
  })
  assert.deepEqual(ambiguousCalls, [plan.freshPrefixKeys.size])
  assert.equal(ambiguous.ambiguous, true)
  assert.equal(ambiguous.count, null)
  assert.deepEqual(ambiguous.asks, [])
  assert.equal(ambiguous.failure, REFERENCE_ROUTE_AMBIGUOUS)
})

test('free-allowance calls with inflated token counts never produce a monetary DIFF, keep usage diagnostics, differ from paid calls, and replay identically', async () => {
  // Positive-tariff seller inflating input tokens: covered by free allowance vs identical paid calls.
  const coveredInput = await audit(
    { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2, freeAllowance: true } },
    { others: [HONEST_BACKER], pricing: MOCK_PRICES },
  )
  assert.equal(coveredInput.record.outcome, 'clean', `free-allowance inflated input must not flag: ${coveredInput.record.reason}`)
  assert.deepEqual(coveredInput.record.judgement!.diffFindings, [])
  assert.equal(coveredInput.record.judgement!.bill.inputMicroUsd, 0)
  assert.equal(coveredInput.record.judgement!.bill.fairInputMicroUsd, 0)
  assert.equal(coveredInput.record.judgement!.bill.inputOverbilled, false)
  assert.ok(coveredInput.record.judgement!.findings.some((f) => f.code === 'INFLATED_INPUT'), 'inflated input must remain visible in token-count diagnostics')
  assert.equal(billingInputUnjudged(coveredInput.record), true, 'its clean outcome says nothing about paid input')
  const replayedInput = stored(coveredInput.record)
  validateAudited(replayedInput, { auditedPeerId: coveredInput.peerId })
  assert.deepEqual(judgeBillingCanary(billingCanaryInput(replayedInput)), replayedInput.judgement)

  const paidInput = await audit(
    { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } },
    { others: [HONEST_BACKER], pricing: MOCK_PRICES },
  )
  assert.equal(paidInput.record.outcome, 'flag')
  assert.ok(paidInput.record.judgement!.diffFindings.includes('INFLATED_INPUT'))
  assert.equal(paidInput.record.judgement!.bill.inputOverbilled, true)
  validateAudited(stored(paidInput.record), { auditedPeerId: paidInput.peerId })

  // Positive-tariff seller inflating output tokens on Chat (suppressed thinking): free allowance vs paid.
  const chatBase: MockSellerBehaviour = { protocols: ['openai-chat-completions'], cache: 'exact' }
  const chatThinking: OutputRequestThinking = { overrides: { reasoning_effort: 'none' } }
  const coveredOutput = await audit(
    { behaviour: { ...chatBase, inflateOutputTo: 50, freeAllowance: true } },
    { others: [HONEST_BACKER], pricing: MOCK_PRICES, thinking: { suppression: chatThinking, unsuppressed: false } },
  )
  assert.equal(coveredOutput.record.outcome, 'clean', `free-allowance inflated output must not flag: ${coveredOutput.record.reason}`)
  assert.deepEqual(coveredOutput.record.judgement!.diffFindings, [])
  assert.equal(coveredOutput.record.judgement!.bill.outputMicroUsd, 0)
  assert.equal(coveredOutput.record.judgement!.bill.fairOutputMicroUsd, 0)
  assert.equal(coveredOutput.record.judgement!.bill.outputOverbilled, false)
  assert.ok(coveredOutput.record.judgement!.findings.some((f) => f.code === 'OUTPUT_INFLATED'), 'inflated output must remain visible in token-count diagnostics')
  const replayedOutput = stored(coveredOutput.record)
  validateAudited(replayedOutput, { auditedPeerId: coveredOutput.peerId })
  assert.deepEqual(judgeBillingCanary(billingCanaryInput(replayedOutput)), replayedOutput.judgement)

  const paidOutput = await audit(
    { behaviour: { ...chatBase, inflateOutputTo: 50 } },
    { others: [HONEST_BACKER], pricing: MOCK_PRICES, thinking: { suppression: chatThinking, unsuppressed: false } },
  )
  assert.equal(paidOutput.record.outcome, 'flag')
  assert.ok(paidOutput.record.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
  assert.equal(paidOutput.record.judgement!.bill.outputOverbilled, true)
  validateAudited(stored(paidOutput.record), { auditedPeerId: paidOutput.peerId })
})

test('billing stores only replay-required fields, omits raw reference upstream metadata from packaged evidence bytes, and validateBilling rejects upstream', async () => {
  const privateUpstream = {
    name: 'internal-gateway-7',
    type: 'openai',
    baseUrl: 'https://private-ref-9911.internal/v1',
    model: 'internal-model-9911',
    protocol: 'openai-chat-completions',
    request: { overrides: { internal_tenant_tag: 'tenant-acct-7741' }, omissions: ['temperature'] },
    providerPin: ['InternalProvider-9'],
  }
  const honestRef = mockReferenceAsk()
  const askWithPrivateUpstream: BillingReferenceAsk = async (bodies, signal) => {
    const answered = await honestRef(bodies, signal)
    return { ...answered, upstream: privateUpstream }
  }
  const targetWallet = sellerWallet()
  const proxy = mockBuyerProxy(new Map([
    [targetWallet.peerId, { behaviour: MESSAGES, wallet: targetWallet, service: SERVICE }],
  ]))
  const peerId = targetWallet.peerId
  const record = await runBilling({
    ...NO_WAIT,
    proxyBaseUrl: 'http://127.0.0.1:8390',
    peerId,
    service: SERVICE,
    protocols: MESSAGES.protocols,
    pricing: MOCK_PRICES,
    responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn: proxy.fetchFn,
    reference: (sanitizeProvider) => measureBillingReference({ ask: askWithPrivateUpstream, sanitizeProvider, ...NO_RETRY_WAIT }),
  })
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  assert.equal('upstream' in (record.reference as unknown as Record<string, unknown>), false, 'stored billing reference must omit raw upstream')

  const dir = await mkdtemp(join(tmpdir(), 'billing-p1-4-'))
  try {
    const summaryPath = join(dir, 'consensus.json')
    const sellerPath = join(dir, 'seller-evidence.json')
    const sellerJson = JSON.stringify({ target: { peerId, service: SERVICE }, billing: stored(record) })
    await writeFile(summaryPath, JSON.stringify({ ok: true }))
    await writeFile(sellerPath, sellerJson)
    const pub = await prepareAuditPublication({
      evidenceDir: dir,
      runId: 'run-p1-4',
      model: SERVICE,
      evidenceHash: `0x${'11'.repeat(32)}`,
      evidencePath: summaryPath,
      evidenceBytes: Buffer.from(JSON.stringify({ ok: true }), 'utf8'),
      referencePaths: [],
      auditEvidencePaths: [sellerPath],
    })
    const packagedSeller = pub.files.find((f) => f.path.endsWith('seller-evidence.json'))!
    const packagedText = Buffer.from(packagedSeller.bytes).toString('utf8')
    for (const marker of ['private-ref-9911.internal', 'tenant-acct-7741', 'internal-gateway-7', 'InternalProvider-9', '"upstream"']) {
      assert.ok(!packagedText.includes(marker), `packaged billing evidence must omit ${marker}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  validateAudited(stored(record), { auditedPeerId: peerId })
  const withUpstream = stored(record)
  ;(withUpstream.reference as unknown as Record<string, unknown>)['upstream'] = privateUpstream
  assert.throws(() => validateAudited(withUpstream, { auditedPeerId: peerId }), /upstream/)
})

test('billing screen scopes reference measurements, witness votes, and output recounts to each audit bank', async () => {
  const bankOld = {
    ...referenceFixture(SERVICE, 10),
    referenceId: 'ref-old-bank',
  } as KbfReferenceV1
  const bankFresh = {
    ...referenceFixture(SERVICE, 10),
    referenceId: 'ref-fresh-bank',
  } as KbfReferenceV1
  const chatSeller: MockSellerBehaviour = { protocols: ['openai-chat-completions'], cache: 'exact', inflateOutputTo: 50 }
  const honestBacker: MockSellerBehaviour = { protocols: ['openai-chat-completions'], cache: 'exact' }
  const targetWallet = sellerWallet()
  const backerWallet = sellerWallet()
  const proxy = mockBuyerProxy(new Map([
    [targetWallet.peerId, { behaviour: chatSeller, wallet: targetWallet, service: SERVICE }],
    [backerWallet.peerId, { behaviour: honestBacker, wallet: backerWallet, service: SERVICE }],
  ]))
  const chatThinking: OutputRequestThinking = { overrides: { reasoning_effort: 'none' } }

  // Case 1: unavailable resumed bank runs first -> fresh bank still measures its own healthy reference & validates.
  const failingRef = mockReferenceAsk({ fail: true })
  const healthyRef = mockReferenceAsk({ provider: 'Provider-Fresh' })
  const screen1 = createBillingScreen<KbfReferenceV1>({
    ...NO_WAIT,
    model: SERVICE,
    sellers: [
      { peerId: targetWallet.peerId, service: SERVICE, protocols: chatSeller.protocols },
      { peerId: backerWallet.peerId, service: SERVICE, protocols: honestBacker.protocols },
    ],
    reference: (bank, sanitizeProvider) => measureBillingReference({
      ask: bank.referenceId === bankOld.referenceId ? failingRef : healthyRef,
      sanitizeProvider,
      ...NO_RETRY_WAIT,
    }),
    askAnswers: (bank) => (bank.referenceId === bankOld.referenceId ? failingRef : healthyRef),
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn: proxy.fetchFn,
  })
  const recOldUnavailable = await screen1.check(
    { peerId: targetWallet.peerId, service: SERVICE, protocols: chatSeller.protocols, pricing: MOCK_PRICES },
    bankOld,
    { suppression: chatThinking, unsuppressed: false },
  )
  assert.equal(recOldUnavailable.reference.count, null)
  const recFreshHealthy = await screen1.check(
    { peerId: targetWallet.peerId, service: SERVICE, protocols: chatSeller.protocols, pricing: MOCK_PRICES },
    bankFresh,
    { suppression: chatThinking, unsuppressed: false },
  )
  assert.ok(recFreshHealthy.reference.count !== null && recFreshHealthy.reference.count > 0, 'fresh bank must not inherit unavailable resumed bank reference')
  assert.equal(recFreshHealthy.outcome, 'flag', recFreshHealthy.reason ?? '')
  assert.ok(recFreshHealthy.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
  validateAudited(stored(recFreshHealthy), { auditedPeerId: targetWallet.peerId })

  // Case 2: both banks healthy with DIFFERENT provider pins -> fresh bank uses its own baseline, isolated witness votes, and matching recount provider.
  const oldHealthyRef = mockReferenceAsk({ provider: 'Provider-Old' })
  const freshHealthyRef = mockReferenceAsk({ provider: 'Provider-Fresh' })
  const screen2 = createBillingScreen<KbfReferenceV1>({
    ...NO_WAIT,
    model: SERVICE,
    sellers: [
      { peerId: targetWallet.peerId, service: SERVICE, protocols: chatSeller.protocols },
      { peerId: backerWallet.peerId, service: SERVICE, protocols: honestBacker.protocols },
    ],
    reference: (bank, sanitizeProvider) => measureBillingReference({
      ask: bank.referenceId === bankOld.referenceId ? oldHealthyRef : freshHealthyRef,
      sanitizeProvider,
      ...NO_RETRY_WAIT,
    }),
    askAnswers: (bank) => (bank.referenceId === bankOld.referenceId ? oldHealthyRef : freshHealthyRef),
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn: proxy.fetchFn,
  })
  const rOld = await screen2.check(
    { peerId: targetWallet.peerId, service: SERVICE, protocols: chatSeller.protocols, pricing: MOCK_PRICES },
    bankOld,
    { suppression: chatThinking, unsuppressed: false },
  )
  const rFresh = await screen2.check(
    { peerId: targetWallet.peerId, service: SERVICE, protocols: chatSeller.protocols, pricing: MOCK_PRICES },
    bankFresh,
    { suppression: chatThinking, unsuppressed: false },
  )
  assert.notEqual(rOld.reference.seed, rFresh.reference.seed, 'each bank must measure its own skeleton')
  assert.equal(rOld.outcome, 'flag')
  assert.equal(rFresh.outcome, 'flag', `fresh bank output recount must match its own baseline provider: ${rFresh.reason}`)
  assert.ok(rFresh.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
  assert.ok(rFresh.answers.length > 0 && rFresh.answers.every((a) => a.provider === rFresh.reference.asks[0]!.provider))
  validateAudited(stored(rOld), { auditedPeerId: targetWallet.peerId })
  validateAudited(stored(rFresh), { auditedPeerId: targetWallet.peerId })
})

test('billing witness whose configured alias appears before its built-in alias is admitted via the built-in alias even after caching an own-audit reply under the configured alias', async () => {
  const canonical = 'claude-opus-5.5'
  const configuredAlias = 'custom-opus-alias'
  const inflating: MockSellerBehaviour = { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 }
  const targetWallet = sellerWallet()
  const witnessWallet = sellerWallet()
  const liveTarget = mockSeller(inflating)
  const liveWitness = mockSeller(MESSAGES)
  const buyer = sellerWallet()
  const exchanges = new Map<string, { peerId: string; service: string; request: import('@antseed/node').SerializedHttpRequest; response: import('@antseed/node').SerializedHttpResponse }>()
  const askedWitnessServices: string[] = []
  const fetchFn: typeof fetch = async (url, init) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const peerId = headers['x-antseed-pin-peer']!
    const requestId = headers['x-antseed-request-id']!
    const path = new URL(String(url)).pathname
    const body = init!.body as Uint8Array
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { model: string }
    const isWitness = peerId === witnessWallet.peerId
    if (isWitness) askedWitnessServices.push(parsed.model)
    const answer = (isWitness ? liveWitness : liveTarget).serve(path, body)
    const responseBytes = new TextEncoder().encode(JSON.stringify(answer.body))
    const forwarded: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers)) if (name === 'anthropic-version') forwarded[name] = value
    exchanges.set(requestId, {
      peerId,
      service: parsed.model,
      request: { requestId, method: 'POST', path, headers: { 'content-type': 'application/json', ...forwarded }, body },
      response: { requestId, statusCode: answer.statusCode, headers: { 'content-type': 'application/json' }, body: responseBytes },
    })
    return new Response(responseBytes, {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-antseed-request-id': requestId,
        'x-antseed-input-usd-per-million': String(MOCK_PRICES.inputUsdPerMillion),
        'x-antseed-output-usd-per-million': String(MOCK_PRICES.outputUsdPerMillion),
        'x-antseed-cached-input-usd-per-million': String(MOCK_PRICES.cachedInputUsdPerMillion),
      },
    })
  }
  const responseAuthReader: ResponseAuthReader = {
    async waitForVerified({ requestId }) {
      const ex = exchanges.get(requestId)!
      const wallet = ex.peerId === witnessWallet.peerId ? witnessWallet : targetWallet
      return signExchange({ request: ex.request, response: ex.response, buyerPeerId: buyer.peerId, seller: wallet, service: ex.service })
    },
    close() {},
  }
  const refAsk = mockReferenceAsk()
  const screen = createBillingScreen<null>({
    ...NO_WAIT,
    model: canonical,
    // Witness peer's configured alias appears BEFORE its built-in alias.
    sellers: [
      { peerId: targetWallet.peerId, service: canonical, protocols: inflating.protocols },
      { peerId: witnessWallet.peerId, service: configuredAlias, protocols: MESSAGES.protocols },
      { peerId: witnessWallet.peerId, service: canonical, protocols: MESSAGES.protocols },
    ],
    reference: (_settings, sanitizeProvider) => measureBillingReference({ ask: refAsk, sanitizeProvider, ...NO_RETRY_WAIT }),
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn,
  })
  // Witness's own audit runs first under its configured alias, caching an inadmissible reply.
  await screen.check(
    { peerId: witnessWallet.peerId, service: configuredAlias, serviceAliases: [canonical, configuredAlias], protocols: MESSAGES.protocols, pricing: MOCK_PRICES },
    null,
    { suppression: null, unsuppressed: true },
  )
  // Now audit target under canonical service: witness must be re-asked under canonical and corroborate the flag.
  const record = await screen.check(
    { peerId: targetWallet.peerId, service: canonical, serviceAliases: [canonical, configuredAlias], protocols: inflating.protocols, pricing: MOCK_PRICES },
    null,
    { suppression: null, unsuppressed: true },
  )
  assert.ok(askedWitnessServices.includes(canonical), `expected witness to be asked under built-in alias ${canonical}, saw ${JSON.stringify(askedWitnessServices)}`)
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  assert.equal(record.crowd?.backers.length, 1)
  assert.equal(record.crowd?.backers[0]?.service, canonical)
  const evidence = { target: { peerId: targetWallet.peerId, service: canonical }, reference: { referenceModel: canonical }, billing: stored(record) }
  assert.doesNotThrow(() => validateStoredChecks(evidence, 'submit'))
  assert.doesNotThrow(() => validateStoredChecks(evidence, 'confirmer'))
})

test('Chat billing treats bare discovery with positive reasoning tokens as reasoning-unsuppressed in live judging and replay', async () => {
  const tenAnswers = Array.from({ length: 10 }, (_, index) => `(${index + 1}) ${index + 1}`).join('\n')
  // Every suppression strategy is refused except bare, which answers cleanly while still reporting positive reasoning tokens.
  const discovery = await discoverThinkingSuppression({
    model: GPT,
    label: 'chat-bare-seller',
    supportsPrefill: true,
    probe: async ({ strategy }) => {
      if (strategy !== 'bare') {
        return {
          ok: false,
          status: 400,
          failure: 'HTTP 400: unsupported reasoning override',
        }
      }
      return {
        ok: true,
        content: tenAnswers,
        reasoningTokens: 120,
        truncated: false,
      }
    },
  })
  assert.equal(discovery.strategy, 'bare')

  const bank = referenceFixture(GPT)
  const resolved = resolveThinking(BILLING_CHECK.thinking, { model: GPT, bank, discovery })
  assert.equal(resolved.seller.strategy, 'bare')

  // Chat seller whose billing replies bill 38 output tokens for short answers and omit both reasoning markers and itemized counts.
  const targetWallet = sellerWallet()
  const backerWallet = sellerWallet()
  const proxy = mockBuyerProxy(new Map([
    [targetWallet.peerId, { behaviour: { protocols: ['openai-chat-completions'], cache: 'exact', inflateOutputTo: 38 }, wallet: targetWallet, service: GPT }],
    [backerWallet.peerId, { behaviour: HONEST_BACKER.behaviour, wallet: backerWallet, service: GPT }],
  ]))
  const ask = mockReferenceAsk()
  const own = createBillingScreen<KbfReferenceV1>({
    ...NO_WAIT,
    sellers: [targetWallet, backerWallet].map((wallet) => ({ peerId: wallet.peerId, service: GPT, protocols: ['openai-chat-completions'] })),
    reference: async (_settings, sanitizeProvider) => measureBillingReference({ ask, sanitizeProvider, ...NO_RETRY_WAIT }),
    askAnswers: () => ask,
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader: proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn: proxy.fetchFn,
  })
  const screen = BILLING_CHECK.screen(own)
  const clock = totalClock()
  try {
    const record = await screen.check({
      seller: { peerId: targetWallet.peerId, service: GPT, serviceAliases: [], protocols: ['openai-chat-completions'], pricing: MOCK_PRICES },
      bank,
      confirming: [],
      lastAuditorAttempt: false,
      thinking: resolved,
      earlier: {},
      clock,
      spare: () => clock.signal,
    })
    assert.ok(record)
    assert.equal(record.variant, 'chat')
    assert.equal(record.thinking, null)
    assert.equal(record.reasoningUnsuppressed, true, 'bare discovery must mark Chat billing as reasoning-unsuppressed')
    assert.equal(record.outcome, 'clean', record.reason ?? '')
    assert.ok(!codes(record).includes('OUTPUT_INFLATED'), JSON.stringify(record.judgement?.findings))
    assert.deepEqual(record.judgement?.output.suspects ?? [], [])
    const roundTripped = stored(record)
    validateAudited(roundTripped, { auditedPeerId: targetWallet.peerId })
    // Tampering a bare Chat record to claim reasoning was suppressed is refused on replay too.
    assert.throws(
      () => validateAudited({ ...stored(record), reasoningUnsuppressed: false }, { auditedPeerId: targetWallet.peerId }),
      /judges reasoning as suppressed/,
    )
    const replayed = judgeBillingCanary(billingCanaryInput(roundTripped))
    assert.equal(replayed.outcome, 'clean', replayed.reason ?? '')
    assert.ok(!replayed.diffFindings.includes('OUTPUT_INFLATED'))
  } finally {
    clock.dispose()
  }
})

test('summarizeBilling and describeBillingSummary omit the +0% clause when a flag has a $0 honest bill', () => {
  const zeroFairRecord: BillingV1 = {
    rule: BILLING_RULE,
    outcome: 'flag',
    reason: 'overbilling (INFLATED_INPUT $0.001000 input billed against $0 fair)',
    service: GPT,
    protocols: ['openai-chat-completions'],
    variant: 'chat',
    pricing: { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 10 },
    thinking: null,
    reasoningUnsuppressed: true,
    reference: { seed: '0123456789abcdef', asks: [], count: 6_000, firstCallCached: 0, failure: null },
    sessions: [],
    answers: [],
    judgement: {
      rule: BILLING_RULE.id,
      outcome: 'flag',
      reason: 'overbilling (INFLATED_INPUT $0.001000 input billed against $0 fair)',
      diffFindings: ['INFLATED_INPUT'],
      findings: [{ code: 'INFLATED_INPUT', calls: ['g1#2'], detail: 'g1#2 billed 6,720 for 6,000' }],
      answeredCalls: 23,
      referenceBacked: true,
      bill: {
        inputMicroUsd: 1_000,
        fairInputMicroUsd: 0,
        outputMicroUsd: 50,
        fairOutputMicroUsd: 50,
        inputExcessPercent: 0,
        outputExcessPercent: 0,
        inputOverbilled: true,
        outputOverbilled: false,
      },
      fixedPrefix: {
        allowance: 1_024,
        fullEditRead: null,
        boundedByFullEdit: false,
        stableAcrossSessions: false,
        coveredByExtraInput: false,
        calls: [],
        status: 'none',
        honestFixedPrefix: 0,
      },
      output: { suspects: [], unmeasured: [], flagged: [], inflated: false, calls: [] },
      paid: { checked: 0, aboveUsage: false, flagged: [], calls: [] },
      cache: {
        verdict: 'measured', h: 1, hLow: 0.8, hHigh: 1, sessions: 2, warmCalls: 14, hits: 14, steadyCalls: 10, steadyMisses: 0, steadyMissP: 1,
        resumeCalls: 0, resumeHits: 0, retained7m: null, editCalls: 3, editShare: 1, systemEditShare: 1, laterMessageEditShare: 1,
        branchCalls: 1, branchHits: 1, discountRatio: 0, findings: [],
      },
    },
  }
  const summary = summarizeBilling(zeroFairRecord)
  assert.equal(summary.inputExcessPercent, undefined, 'zero fair input bill must not store a misleading 0% excess')
  assert.equal(summary.outputExcessPercent, 0)
  const describedSummary = describeBillingSummary(summary)
  const describedFlag = describeBillingFlag(zeroFairRecord)
  assert.doesNotMatch(describedSummary, /\+0%/)
  assert.doesNotMatch(describedFlag, /\+0%/)
  assert.match(describedSummary, /input billed above the prompt \(INFLATED_INPUT\) on chat$/)
  // Even a stored summary carrying inputExcessPercent: 0 must not emit "+0% over the honest bill".
  assert.doesNotMatch(describeBillingSummary({ ...summary, inputExcessPercent: 0 }), /\+0%/)
})
