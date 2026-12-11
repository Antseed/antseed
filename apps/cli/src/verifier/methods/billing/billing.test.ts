import assert from 'node:assert/strict'
import test from 'node:test'
import { KBF_THINKING_PREFILL, computeReferenceId, type KbfReferenceV1 } from '@antseed/fingerprints'
import { ConcurrencyLimiter } from '../../audit-concurrency.js'
import type { MethodEnv, MethodRun } from '../../audit-method.js'
import { referenceFixture } from '../../model-audit-fixtures.test-support.js'
import type { ResponseAuthReader } from '../../response-auth-reader.js'
import type { RequestSpendReader } from '../../spend-reader.js'
import type { SellerClock } from '../shared/seller-clock.js'
import { totalClock } from '../shared/seller-clock.test-support.js'
import { BILLING_RULE, fairUsageMicroUsd, judgeBillingCanary, maxAcceptableClaimMicroUsd } from './billing-judge.js'
import { readBillingExchange, readSignedBillingUsage } from './billing-usage.js'
import {
  BILLING_SESSIONS,
  billingCallRequest,
  billingCanaryInput,
  billingFingerprint,
  billingPaidRequests,
  billingReferencePlan,
  billingRequestCount,
  billingSessionCalls,
  billingSkeleton,
  createBillingScreen,
  describeBillingFlag,
  isBillingRecord,
  measureBillingReference,
  runBilling,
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
import { BILLING_CHECK } from './method.js'
import type { OutputRequestThinking } from '../shared/output-usage.js'
import { SIGNED_REQUEST_TRIES, sendSignedRequest, signedExchange, waitUnlessStopped, type SignedSellerRequestV1 } from '../shared/signed-seller-request.js'
import { MOCK_PRICES, answerBody, mockBuyerProxy, mockReferenceAsk, sellerWallet, type MockSellerBehaviour } from './billing.test-support.js'

const SERVICE = 'claude-sonnet-5'
const GPT = 'gpt-5'
/** No wait before the reference is asked again for an ask that reported no input. */
const NO_RETRY_WAIT = { retryDelayMs: 0 }
const NO_WAIT = { gapMs: () => 0, pause: async () => {}, ...NO_RETRY_WAIT }

/** A JSON round trip: what `verifier submit` and a confirming auditor read. */
const stored = (record: BillingV1): BillingV1 => JSON.parse(JSON.stringify(record)) as BillingV1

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
    reference: async () => measureBillingReference({ ask, ...NO_RETRY_WAIT }),
    askAnswers: () => (options.answers ? options.answers(ask) : ask),
    proxyBaseUrl: 'http://127.0.0.1:8390',
    responseAuthReader: options.reader ? options.reader(proxy, wallets[0]!.wallet.peerId) : proxy.responseAuthReader,
    limiter: new ConcurrencyLimiter(4),
    fetchFn: options.fetch ? options.fetch(proxy) : proxy.fetchFn,
    ...(options.spend ? { spendReader: options.spend(proxy) } : {}),
    ...(options.spendTag ? { spendTag: options.spendTag } : {}),
    ...(options.spendTimeoutMs !== undefined ? { spendTimeoutMs: options.spendTimeoutMs } : {}),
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
  assert.ok(edit[4]!.view.system.startsWith('Session fedcba9876543210.'))
  assert.equal(edit[5]!.edit!.kept, 0)
  // Every session leads with its own nonce at character 0.
  assert.ok(plans[0]![0]!.view.system.startsWith('Session fedcba9876543210. '))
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
  validateBilling(stored(record), { auditedPeerId: peerId })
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
  assert.match(String(sent[0]!.body['prompt_cache_key']), /^canary-[0-9a-f]{16}$/)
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
  validateBilling(stored(record), { auditedPeerId: peerId })
})

test('a Chat-only Claude seller is sent breakpoints, and one that refuses them with HTTP 400 is asked again without them, clean', async () => {
  const accepting = await audit({ behaviour: CHAT_CLAUDE })
  assert.equal(accepting.record.variant, 'chat+cc')
  assert.equal(accepting.record.outcome, 'clean', accepting.record.reason ?? '')
  assert.ok(accepting.record.sessions.every((session) => !session.breakpointsDropped && session.variant === 'chat+cc'))
  validateBilling(stored(accepting.record), { auditedPeerId: accepting.peerId })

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
  validateBilling(stored(record), { auditedPeerId: peerId })
  // The refused request is paid for with the rest.
  assert.equal(billingPaidRequests(record).length, 24)
})

test('a plain Chat seller of a non-Claude model gets no breakpoints', async () => {
  const { record, peerId, proxy } = await audit({ behaviour: { protocols: ['openai-chat-completions'], cache: 'exact' }, service: GPT })
  assert.equal(record.variant, 'chat')
  assert.ok(proxy.requests.filter((request) => request.peerId === peerId).every((request) => !JSON.stringify(request.body).includes('cache_control')))
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateBilling(stored(record), { auditedPeerId: peerId })
})

test('a seller whose upstream starts every prompt with a fixed 3,000-token prompt the reference has too is clean, with no first-call read', async () => {
  const { record, peerId } = await audit({ behaviour: { ...MESSAGES, preamble: 3_000 } }, { reference: { preamble: 3_000 } })
  assert.equal(record.reference.firstCallCached, 3_000)
  assert.equal(record.sessions[0]!.calls[0]!.usage!.cachedRead, 3_000)
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  assert.ok(!codes(record).includes('FIRST_CALL_READ'))
  assert.ok(!codes(record).includes('READ_PAST_EDIT'))
  validateBilling(stored(record), { auditedPeerId: peerId })
})

test('a seller billing input above the prompt from call 2 on is a flag when another seller backs the reference, undecided when none does', async () => {
  const inflating: Seller = { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }
  const backed = await audit(inflating, { others: [HONEST_BACKER] })
  assert.equal(backed.record.outcome, 'flag', backed.record.reason ?? '')
  assert.ok(backed.record.judgement!.diffFindings.includes('INFLATED_INPUT'))
  assert.equal(backed.record.crowd?.backers.length, 1)
  assert.match(describeBillingFlag(backed.record), /^billing check \(billing-v1\): billing: input billed above the prompt \(INFLATED_INPUT\)/)
  validateBilling(stored(backed.record), { auditedPeerId: backed.peerId })

  const alone = await audit(inflating)
  assert.equal(alone.record.outcome, 'inconclusive')
  assert.ok(codes(alone.record).includes('REFERENCE_NOT_BACKED'))
  validateBilling(stored(alone.record), { auditedPeerId: alone.peerId })
})

test('a Chat seller billing output above its short answers is a flag once the reference counts the answers', async () => {
  // Chat calls carry the seller's thinking setting, so output that itemises no reasoning is judged there.
  const { record, peerId, ask } = await audit({ behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 30 } }, { others: [HONEST_BACKER] })
  assert.equal(record.variant, 'chat+cc')
  assert.equal(record.reasoningUnsuppressed, false)
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  assert.ok(record.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
  assert.ok(record.answers.length >= 2)
  assert.ok(ask.asked > billingReferencePlan(billingSkeleton(record.reference.seed)).asks.length)
  validateBilling(stored(record), { auditedPeerId: peerId })
})

test('a seller that reads its cache past the edits is a flag (READ_PAST_EDIT), the later-message edit among them', async () => {
  // Its first calls read too, so the fixed-prefix rule is decided on the reference, which another seller backs.
  const { record, peerId } = await audit({ behaviour: { ...MESSAGES, cache: 'blind' } }, { others: [HONEST_BACKER] })
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  assert.ok(record.judgement!.diffFindings.includes('READ_PAST_EDIT'))
  const pastEdit = record.judgement!.findings.find((finding) => finding.code === 'READ_PAST_EDIT')!
  assert.ok(pastEdit.calls.includes('x1#4'), pastEdit.calls.join(','))
  assert.equal(record.judgement!.cache.verdict, 'impossible-usage')
  validateBilling(stored(record), { auditedPeerId: peerId })
})

test('without a reference the seller is not asked, the check is undecided, and inactive for the model', async () => {
  const { record, peerId, proxy } = await audit({ behaviour: MESSAGES }, { reference: { fail: true } })
  assert.equal(record.outcome, 'inconclusive')
  assert.match(record.reason ?? '', /^no reference to compare with/)
  assert.equal(proxy.requests.length, 0)
  assert.deepEqual(record.sessions, [])
  validateBilling(stored(record), { auditedPeerId: peerId })
  assert.equal(BILLING_CHECK.findings[0]!.inactiveOfRecord!(record)?.cause, 'run')
})

test('the reference asks are one plan per model and run, measured once for every seller', async () => {
  const ask = mockReferenceAsk()
  let measured = 0
  const reference = async (): Promise<BillingReferenceV1> => { measured += 1; return measureBillingReference({ ask }) }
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
    validateBilling(stored(base), { auditedPeerId: base === flagged.record ? flagged.peerId : clean.peerId })
    assert.throws(() => validateBilling(tampered, { auditedPeerId: base === flagged.record ? flagged.peerId : clean.peerId }), message, name)
  }
  // The audited seller cannot back its own accusation.
  assert.throws(() => validateBilling(stored(flagged.record), { auditedPeerId: flagged.record.crowd!.backers[0]!.peerId }), /is the audited seller/)
})

test('a stored record keeps its shape, and the fingerprint is stable JSON with the rule and the judge', () => {
  assert.equal(isBillingRecord({}), false)
  const fingerprint = billingFingerprint()
  assert.deepEqual(fingerprint['rule'], BILLING_RULE)
  assert.equal(JSON.stringify(fingerprint), JSON.stringify(billingFingerprint()))
  assert.ok(fingerprint['judge'])
  assert.deepEqual(fingerprint['variants'], ['messages+cc', 'messages+cc', 'chat', 'responses+key', 'chat+cc', 'chat', 'chat'])
  // Only a level other than none, or nothing suppressed (bare-expanded), leaves reasoning on.
  assert.deepEqual(fingerprint['reasoningOn'], [
    [null, false],
    ['chat-reasoning-effort-none', false], ['chat-reasoning-effort-minimal', true], ['chat-reasoning-effort-low', true],
    ['reasoning-effort-none', false], ['reasoning-effort-minimal', true], ['reasoning-effort-low', true],
    ['disable-thinking', false], ['enable-thinking-false', false], ['prefill', false], ['bare', false], ['bare-expanded', true],
    ['chat-reasoning-effort-low', false],
  ])
})

test('a stored setting leaves reasoning on by the members it sends, and by its strategy name only when it sends none', () => {
  const on = (thinking: unknown) => thinkingLeavesReasoningOn(thinking as OutputRequestThinking)
  const leftOn = ['chat-reasoning-effort-low', 'chat-reasoning-effort-minimal', 'reasoning-effort-low', 'bare-expanded']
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
    ['chat-reasoning-effort-none', false], ['reasoning-effort-none', false], ['disable-thinking', false], ['bare', false],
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
  validateBilling(stored(record), { auditedPeerId: wallet.peerId })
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
  validateBilling(stored(record), { auditedPeerId: peerId })
})

test('a seller paid its usage plus the buyer\'s rounding allowance is clean; one call above it, or a feed without the request, decides nothing', async () => {
  // At the check's rounding allowance on every call (`maxAcceptableClaimMicroUsd`): nothing reported.
  const atCap = await audit({ behaviour: MESSAGES }, { spend: spendFeed((fair) => maxAcceptableClaimMicroUsd(fair)) })
  assert.equal(atCap.record.outcome, 'clean', atCap.record.reason ?? '')
  assert.equal(atCap.record.judgement!.paid.checked, 23)
  assert.deepEqual(atCap.record.judgement!.paid.flagged, [])
  validateBilling(stored(atCap.record), { auditedPeerId: atCap.peerId })

  // A single call above the usage (a channel-boundary glitch) is below `paidMinFlagCalls`: clean.
  const once = await audit({ behaviour: MESSAGES }, { spend: spendFeed((fair, call) => (call === 5 ? fair * 2n : fair)) })
  assert.equal(once.record.outcome, 'clean', once.record.reason ?? '')
  assert.equal(once.record.judgement!.paid.flagged.length, 1)
  validateBilling(stored(once.record), { auditedPeerId: once.peerId })

  // The feed has no spend for the requests (an older buyer, or none recorded): every payment is unknown and skipped.
  const none = await audit({ behaviour: MESSAGES }, { spend: spendFeed(() => null) })
  assert.equal(none.record.outcome, 'clean', none.record.reason ?? '')
  assert.ok(none.record.sessions.flatMap((session) => session.calls).every((call) => call.paidMicroUsd === null))
  assert.equal(none.record.judgement!.paid.checked, 0)
  validateBilling(stored(none.record), { auditedPeerId: none.peerId })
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
  for (const [name, tampered, peerId, message] of refusals) assert.throws(() => validateBilling(tampered, { auditedPeerId: peerId }), message, name)
  validateBilling(stored(honest.record), { auditedPeerId: honest.peerId })
  validateBilling(stored(stepAbove.record), { auditedPeerId: stepAbove.peerId })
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
  validateBilling(stored(record), { auditedPeerId: peerId })
})

/** Each API shape, with a member the record does not send added to the request its seller signs. */
const SHAPES: ReadonlyArray<{ name: string; seller: Seller; limit: string; reasoning: [string, unknown] }> = [
  { name: 'messages+cc', seller: { behaviour: MESSAGES }, limit: 'max_tokens', reasoning: ['thinking', { type: 'enabled', budget_tokens: 2_048 }] },
  { name: 'responses+key', seller: { behaviour: RESPONSES, service: GPT }, limit: 'max_output_tokens', reasoning: ['reasoning', { effort: 'high' }] },
  { name: 'chat+cc', seller: { behaviour: CHAT_CLAUDE }, limit: 'max_tokens', reasoning: ['reasoning_effort', 'high'] },
]

test('validateBilling refuses a signed request that carries tools, another reply limit or a reasoning setting the record does not name, in each API', async () => {
  for (const shape of SHAPES) {
    const honest = await audit(shape.seller)
    assert.equal(honest.record.variant, shape.name)
    validateBilling(stored(honest.record), { auditedPeerId: honest.peerId })
    const changes: Array<[string, (body: Record<string, unknown>) => Record<string, unknown>]> = [
      ['tools', (body) => ({ ...body, tools: [{ type: 'function', function: { name: 'lookup', description: 'x'.repeat(4_000), parameters: { type: 'object' } } }] })],
      ['limit', (body) => ({ ...body, [shape.limit]: 4_096 })],
      ['reasoning', (body) => ({ ...body, [shape.reasoning[0]]: shape.reasoning[1] })],
    ]
    for (const [what, change] of changes) {
      const { record, peerId } = await audit(shape.seller, { alter: (_target, _path, body) => change(body) })
      assert.throws(() => validateBilling(stored(record), { auditedPeerId: peerId }), /signed request is not the call's request/, `${shape.name}: ${what}`)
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
  tampered.crowd!.backers = [{ peerId: backer, service: SERVICE, nonce, thinking: null, request }]
  assert.throws(() => validateBilling(tampered, { auditedPeerId: peerId }), /billing check backing seller 1: its signed request is not the first call/)
})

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
    validateBilling(stored(record), { auditedPeerId: peerId })
    // A record that says its reasoning was suppressed on a call that sent no setting does not follow from its variant.
    assert.throws(() => validateBilling({ ...stored(record), reasoningUnsuppressed: false }, { auditedPeerId: peerId }), /reasoning/)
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
    validateBilling(stored(real.record), { auditedPeerId: real.peerId })
    for (const [what, suppression] of settings) {
      const { record, peerId } = await audit(seller, { thinking: { suppression, unsuppressed: false } })
      assert.ok(record.variant === 'chat' || record.variant === 'chat+cc')
      assert.throws(() => validateBilling(stored(record), { auditedPeerId: peerId }), /thinking setting is not one discovery sends/, `${record.variant}: ${what}`)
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
    tampered.crowd!.backers = [{ peerId: backer, service: SERVICE, nonce, thinking: { overrides }, request }]
    assert.throws(() => validateBilling(tampered, { auditedPeerId: peerId }), /billing check backing seller 1: its thinking setting is not one discovery sends/, Object.keys(overrides)[0])
  }
})

test('validateBilling refuses a signed request that names a member twice, though its last copy is the call\'s', async () => {
  const other = [{ role: 'user', content: 'another conversation the seller may have read first' }]
  const { record, peerId } = await audit({ behaviour: CHAT_CLAUDE, service: GPT }, {
    alter: (_target, _path, body) => `{"messages":${JSON.stringify(other)},${JSON.stringify(body).slice(1)}`,
  })
  assert.throws(() => validateBilling(stored(record), { auditedPeerId: peerId }), /signed request is not the call's request/)
  const honest = await audit({ behaviour: CHAT_CLAUDE, service: GPT })
  validateBilling(stored(honest.record), { auditedPeerId: honest.peerId })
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
      onFirstCall: (_call, _nonce, thinking) => { voted.push(thinking) },
    })
    assert.equal(record.variant, shape.name)
    assert.equal(record.thinking, null, shape.name)
    assert.deepEqual(voted, [null], shape.name)
    validateBilling(stored(record), { auditedPeerId: wallet.peerId })
  }
})

test('validateBilling refuses a thinking setting stored on Messages or Responses calls, for the record and for a backer', async () => {
  const setting: OutputRequestThinking = { overrides: { reasoning_effort: 'none' } }
  for (const shape of SHAPES.filter((entry) => entry.name !== 'chat+cc')) {
    const service = shape.seller.service ?? SERVICE
    const { record, peerId } = await audit(shape.seller)
    assert.equal(record.variant, shape.name)
    validateBilling(stored(record), { auditedPeerId: peerId })
    assert.throws(() => validateBilling({ ...stored(record), thinking: setting }, { auditedPeerId: peerId }), /stores a thinking setting on calls that carry none/, shape.name)
    // A backer whose first call is in this API, its stored setting changed after the run.
    const audited = await audit({ behaviour: { ...CHAT_CLAUDE, inflateInput: 1_500, inflateFrom: 2 }, service }, { others: [shape.seller] })
    assert.equal(audited.record.crowd!.backers.length, 1, shape.name)
    assert.equal(audited.record.crowd!.backers[0]!.request!.variant, shape.name)
    validateBilling(stored(audited.record), { auditedPeerId: audited.peerId })
    const tampered = stored(audited.record)
    tampered.crowd!.backers[0]!.thinking = setting
    assert.throws(() => validateBilling(tampered, { auditedPeerId: audited.peerId }), /billing check backing seller 1: stores a thinking setting on a call that carries none/, shape.name)
  }
})

// ── a reference ask without input tokens ─────────────────────────────────────────────────────────────────────────

/** The plan's ask of the answer lead (`[base system, answer lead]`): the second ask of every plan. */
const ANSWER_BASE_ASK = 1

test('a reference ask that reports 0 input tokens is asked again alone, and the reference counts once it answers', async () => {
  const ask = mockReferenceAsk({ zero: (call, index) => call === 1 && index === ANSWER_BASE_ASK })
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const asks = billingReferencePlan(billingSkeleton(measured.seed)).asks.length
  assert.deepEqual(ask.calls, [asks, 1])
  assert.equal(measured.failure, null)
  assert.ok(measured.count !== null && measured.count > 0)
  assert.ok(measured.asks.every((entry) => entry.inputTokens !== null && entry.inputTokens > 0))
  // A seller checked against it is judged, and its record follows from what it stores.
  const { record, peerId } = await audit({ behaviour: MESSAGES }, { reference: { zero: (call, index) => call === 1 && index === ANSWER_BASE_ASK } })
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateBilling(stored(record), { auditedPeerId: peerId })
})

test('a reference ask that reports 0 input tokens on every try leaves the reference without a count', async () => {
  const ask = mockReferenceAsk({ zero: (call, index) => (call === 1 ? index === ANSWER_BASE_ASK : index === 0) })
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const asks = billingReferencePlan(billingSkeleton(measured.seed)).asks.length
  assert.deepEqual(ask.calls, [asks, 1, 1])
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
    ['a retry that rejects twice', (call, honest) => (call === 1 ? zeroAt(honest, ANSWER_BASE_ASK) : 'throw'), [1, 1], 'the reference reported no input tokens on an ask'],
    ['a retry that answers another number of bodies', (call, honest) => (call === 1
      ? zeroAt(honest, ANSWER_BASE_ASK)
      : { ...honest, results: [...honest.results, ...honest.results] }), [1], 'the reference reported no input tokens on an ask'],
    ['a retry answered by another provider', (call, honest) => (call === 1
      ? zeroAt(honest, ANSWER_BASE_ASK)
      : answerAt(honest, 0, { provider: 'Provider-B' })), [1], 'the reference answered from more than one provider (Provider-A, Provider-B)'],
  ]
  for (const [name, script, retries, failure] of cases) {
    const ask = scriptedReferenceAsk(script)
    const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
    const asks = billingReferencePlan(billingSkeleton(measured.seed)).asks.length
    assert.deepEqual(ask.calls, [asks, ...retries], name)
    assert.equal(measured.count, null, name)
    assert.equal(measured.failure, failure, name)
  }
})

test('a reference retry that rejects once is followed by the third try, which counts', async () => {
  const ask = scriptedReferenceAsk((call, honest) => (call === 1 ? zeroAt(honest, ANSWER_BASE_ASK) : call === 2 ? 'throw' : honest))
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const asks = billingReferencePlan(billingSkeleton(measured.seed)).asks.length
  assert.deepEqual(ask.calls, [asks, 1, 1])
  assert.equal(measured.failure, null)
  assert.ok(measured.count !== null && measured.count > 0)
})

test('unnamed reference answers whose retry says the route served more than one provider are ambiguous, with no count', async () => {
  const unnamed = (answers: ReferenceAnswers): ReferenceAnswers => ({ ...answers, results: answers.results.map((result) => ({ ...result, provider: null })) })
  const ask = scriptedReferenceAsk((call, honest) => (call === 1
    ? zeroAt(unnamed(honest), ANSWER_BASE_ASK)
    : { ...unnamed(honest), oneProvider: false }))
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const asks = billingReferencePlan(billingSkeleton(measured.seed)).asks.length
  assert.deepEqual(ask.calls, [asks, 1])
  assert.equal(measured.ambiguous, true)
  assert.equal(measured.count, null)
  assert.equal(measured.failure, REFERENCE_ROUTE_AMBIGUOUS)
})

test('a reference retry that counts clears the first try\'s failure and keeps the upstream the retry names', async () => {
  const failed = scriptedReferenceAsk((call, honest) => (call === 1
    ? answerAt(honest, ANSWER_BASE_ASK, { inputTokens: null, failure: 'HTTP 502' })
    : honest))
  const recovered = await measureBillingReference({ ask: failed, ...NO_RETRY_WAIT })
  assert.deepEqual(failed.calls.slice(1), [1])
  assert.equal(recovered.failure, null)
  assert.ok(recovered.count !== null && recovered.count > 0)

  const unnamedUpstream = scriptedReferenceAsk((call, honest) => (call === 1 ? { ...zeroAt(honest, ANSWER_BASE_ASK), upstream: null } : honest))
  const kept = await measureBillingReference({ ask: unnamedUpstream, ...NO_RETRY_WAIT })
  assert.deepEqual(kept.upstream, { name: 'referenceEndpoint', type: 'openai', model: 'mock-model' })
  assert.ok(kept.count !== null)
})

test('a fractional or negative reference count is asked again like a 0, and counts once the retry answers', async () => {
  const ask = scriptedReferenceAsk((call, honest) => (call === 1
    ? answerAt(answerAt(honest, 0, { inputTokens: 1.5 }), ANSWER_BASE_ASK, { inputTokens: -3 })
    : honest))
  const measured = await measureBillingReference({ ask, ...NO_RETRY_WAIT })
  const asks = billingReferencePlan(billingSkeleton(measured.seed)).asks.length
  assert.deepEqual(ask.calls, [asks, 2])
  assert.equal(measured.failure, null)
  assert.ok(measured.count !== null && measured.count > 0)
})

test('a reference that never answers, first or on a retry, leaves no count once its time limit is reached, promptly', async () => {
  const silentRetry = scriptedReferenceAsk((call, honest) => (call === 1 ? zeroAt(honest, ANSWER_BASE_ASK) : 'never'))
  let started = Date.now()
  const retried = await measureBillingReference({ ask: silentRetry, timeLimitMs: 300, ...NO_RETRY_WAIT })
  assert.ok(Date.now() - started < 5_000, `returned after ${Date.now() - started}ms`)
  assert.deepEqual(silentRetry.calls.slice(1), [1])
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
    reference: async () => measureBillingReference({ ask: mockReferenceAsk(), ...NO_RETRY_WAIT }),
    askAnswers: answers,
  })
  assert.ok(stoppedAt > 0, 'the answers were asked')
  assert.ok(Date.now() - stoppedAt < 5_000, `returned ${Date.now() - stoppedAt}ms after the stop`)
  assert.ok(record.answers.length > 0)
  assert.ok(record.answers.every((answer) => answer.inputTokens === null))
  assert.ok(!codes(record).includes('OUTPUT_INFLATED'))
  assert.notEqual(record.outcome, 'flag')
  validateBilling(stored(record), { auditedPeerId: wallet.peerId })
})

test('an output suspect\'s answer the reference counts as 0 input tokens is asked again alone, and stays uncounted, never 0, when it keeps doing so', async () => {
  const inflating: Seller = { behaviour: { ...CHAT_CLAUDE, inflateOutputTo: 30 } }
  // The reference's first request is its plan; the second asks the suspects' answers.
  const once = await audit(inflating, { others: [HONEST_BACKER], reference: { zero: (call, index) => call === 2 && index === 0 } })
  const asks = billingReferencePlan(billingSkeleton(once.record.reference.seed)).asks.length
  assert.deepEqual(once.ask.calls, [asks, once.record.answers.length, 1])
  assert.ok(once.record.answers.length >= 2)
  assert.ok(once.record.answers.every((answer) => answer.inputTokens !== null && answer.inputTokens > 0))
  assert.ok(once.record.sessions.flatMap((session) => session.calls).filter((call) => call.refAnswer !== undefined).every((call) => call.refAnswer !== null))
  assert.equal(once.record.outcome, 'flag', once.record.reason ?? '')
  validateBilling(stored(once.record), { auditedPeerId: once.peerId })

  const always = await audit(inflating, { others: [HONEST_BACKER], reference: { zero: (call, index) => call >= 2 && index === 0 } })
  assert.deepEqual(always.ask.calls, [asks, always.record.answers.length, 1, 1])
  const first = always.record.answers[0]!
  assert.equal(first.inputTokens, null)
  const [session, call] = first.id.split('#')
  assert.equal(always.record.sessions.find((entry) => entry.id === session)!.calls.find((entry) => entry.call === Number(call))!.refAnswer, null)
  validateBilling(stored(always.record), { auditedPeerId: always.peerId })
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

test('the billing reference is asked with the bank\'s thinking fields and a reply limit of 64, never with the bank\'s prefill', async () => {
  const banks: ReadonlyArray<[string, KbfReferenceV1, Record<string, unknown>]> = [
    ['a reasoning level', bankAskedWith({ reasoning: { effort: 'minimal' } }), { reasoning: { effort: 'minimal' } }],
    ['a reasoning level and a prefill', bankAskedWith({ reasoning: { effort: 'none' } }, KBF_THINKING_PREFILL), { reasoning: { effort: 'none' } }],
  ]
  for (const [what, bank, fields] of banks) {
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
    assert.equal(sent.length, plan.asks.length, what)
    for (const [index, body] of sent.entries()) {
      // The bank's fields first, then the ask's own: its conversation as planned, with no prefill turn after it.
      assert.deepEqual(body, { ...fields, messages: plan.asks[index]!.messages, max_tokens: 64, stream: false }, what)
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
  validateBilling(stored(record), { auditedPeerId: peerId })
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
  validateBilling(stored(record), { auditedPeerId: peerId })
  // The refused request is paid for and stored with the rest.
  assert.equal(billingRequestCount(record), 24)
  assert.equal(BILLING_CHECK.requests(record).length, 24)

  const inflating = await audit({ behaviour: { ...REFUSES_THINKING, inflateInput: 1_500, inflateFrom: 2 }, service: GPT }, { others: [GPT_BACKER], thinking: SUPPRESSED })
  assert.equal(withRefusal(inflating.record).thinkingRefused?.statusCode, 400)
  assert.equal(inflating.record.outcome, 'flag', inflating.record.reason ?? '')
  assert.ok(inflating.record.judgement!.diffFindings.includes('INFLATED_INPUT'))
  validateBilling(stored(inflating.record), { auditedPeerId: inflating.peerId })
})

test('a Chat seller asked without its refused thinking setting is never OUTPUT_INFLATED for reasoning it does not itemise', async () => {
  const { record, peerId } = await audit({ behaviour: { ...REFUSES_THINKING, inflateOutputTo: 40, hideReasoning: true }, service: GPT }, { others: [GPT_BACKER], thinking: SUPPRESSED })
  assert.equal(withRefusal(record).thinkingRefused?.statusCode, 400)
  assert.equal(record.reasoningUnsuppressed, true)
  assert.ok(!codes(record).includes('OUTPUT_INFLATED'), JSON.stringify(record.judgement!.findings))
  assert.equal(record.outcome, 'clean', record.reason ?? '')
  validateBilling(stored(record), { auditedPeerId: peerId })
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
    validateBilling(stored(record), { auditedPeerId: peerId })
    // A stored record of that setting that judges reasoning as suppressed is judged from its setting all the same.
    const suppressed = { ...stored(record), reasoningUnsuppressed: false }
    const judged = judgeBillingCanary(billingCanaryInput(suppressed))
    assert.equal(judged.outcome, 'clean', `${level}: ${judged.reason ?? ''}`)
    assert.ok(!judged.diffFindings.includes('OUTPUT_INFLATED'), level)
    validateBilling(suppressed, { auditedPeerId: peerId })
  }
})

test('a Chat seller asked at the thinking level none is still judged on output it does not itemise', async () => {
  const { record, peerId } = await audit({ behaviour: { ...HONEST_BACKER.behaviour, inflateOutputTo: 30 }, service: GPT }, { others: [GPT_BACKER], thinking: chatLevel('none') })
  assert.equal(record.variant, 'chat')
  assert.equal(record.reasoningUnsuppressed, false)
  assert.equal(record.outcome, 'flag', record.reason ?? '')
  assert.ok(record.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
  validateBilling(stored(record), { auditedPeerId: peerId })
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
  validateBilling(stored(record), { auditedPeerId: peerId })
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
  validateBilling(stored(onlyThinking.record), { auditedPeerId: onlyThinking.peerId })
})

test('validateBilling refuses a stored thinking refusal the rule does not fall back from, or one the record does not follow', async () => {
  const recovered = await audit({ behaviour: REFUSES_THINKING, service: GPT }, { thinking: SUPPRESSED })
  assert.ok(withRefusal(recovered.record).thinkingRefused, 'the first call was refused for its thinking setting')
  validateBilling(stored(recovered.record), { auditedPeerId: recovered.peerId })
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
  for (const [name, tampered, peerId, message] of refusals) assert.throws(() => validateBilling(tampered, { auditedPeerId: peerId }), message, name)
})

test('validateBilling refuses a stored thinking or breakpoint refusal without 1 to SIGNED_REQUEST_TRIES request IDs or its attempt costs', async () => {
  const thinking = await audit({ behaviour: REFUSES_THINKING, service: GPT }, { thinking: SUPPRESSED })
  const breakpoints = await audit({ behaviour: { ...CHAT_CLAUDE, rejectChatCacheControl: true } })
  validateBilling(stored(thinking.record), { auditedPeerId: thinking.peerId })
  validateBilling(stored(breakpoints.record), { auditedPeerId: breakpoints.peerId })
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
    assert.throws(() => validateBilling(onThinking, { auditedPeerId: thinking.peerId }), /thinking refusal the rule does not fall back from/, `thinking refusal: ${name}`)
    const onBreakpoints = stored(breakpoints.record)
    change(onBreakpoints.sessions[0]!.refused as unknown as Record<string, unknown>)
    assert.throws(() => validateBilling(onBreakpoints, { auditedPeerId: breakpoints.peerId }), /session g1 stores a refusal the rule does not fall back from/, `breakpoint refusal: ${name}`)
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
  for (const { record, peerId } of [honest, thinking, breakpoints]) validateBilling(stored(record), { auditedPeerId: peerId })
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
  for (const [name, tampered, peerId, message] of refusals) assert.throws(() => validateBilling(tampered, { auditedPeerId: peerId }), message, name)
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
  validateBilling(stored(record), { auditedPeerId: peerId })

  // What does not rest on the cache's history is still judged on those calls: input billed above the prompt.
  const inflating = await audit({ behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 } }, { others: [HONEST_BACKER], reader: retried })
  assert.equal(inflating.record.outcome, 'flag', inflating.record.reason ?? '')
  assert.ok(inflating.record.judgement!.diffFindings.includes('INFLATED_INPUT'))
  assert.ok(!codes(inflating.record).includes('READ_ABOVE_PREFIX'), JSON.stringify(inflating.record.judgement!.findings))
  validateBilling(stored(inflating.record), { auditedPeerId: inflating.peerId })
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
  validateBilling(stored(record), { auditedPeerId: peerId })
})

test('a reference ask that read a cache an earlier try or ask warmed does not raise the reference\'s own first-call cache', async () => {
  const seed = '0123456789abcdef'
  const plan = billingReferencePlan(billingSkeleton(seed))
  const at = (key: string): number => plan.asks.findIndex((ask) => ask.key === key)
  const first = at(plan.first)
  // The system-edit call's ask keeps most of the first ask's system prompt: a prefix an earlier ask sent.
  const systemEdit = at(plan.formulas.get('x1#5')!.plus[0]!)
  assert.ok(first >= 0 && systemEdit > first)
  const cases: ReadonlyArray<[string, (call: number, honest: ReferenceAnswers) => ReferenceAnswers, number[]]> = [
    ['the first call\'s ask, read on its retry', (call, honest) => (call === 1
      ? answerAt(honest, first, { inputTokens: null })
      : answerAt(honest, 0, { cachedRead: 4_500 })), [plan.asks.length, 1]],
    ['an ask that shares its prefix with an earlier one', (_call, honest) => answerAt(honest, systemEdit, { cachedRead: 3_800 }), [plan.asks.length]],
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
  const first = plan.asks.findIndex((ask) => ask.key === plan.first)
  assert.ok(first >= 0)
  // Answered on the first outer ask, but only on the client's second try: the first try may have warmed the cache.
  const ask = scriptedReferenceAsk((_call, honest) => answerAt(honest, first, { cachedRead: 4_500, retried: true }))
  const measured = await measureBillingReference({ ask, seed, ...NO_RETRY_WAIT })
  assert.deepEqual(ask.calls, [plan.asks.length])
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
    validateBilling(stored(record), { auditedPeerId: peerId })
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
      clock: answersClock,
      answers: (ask) => (bodies, signal) => slowly(answersClock, () => ask(bodies, signal)),
    })
    assert.equal(answersClock.signal.aborted, false, 'the answer count ran on the audited seller\'s total time')
    assert.ok(record.answers.length >= 2)
    assert.equal(record.outcome, 'flag', record.reason ?? '')
    assert.ok(record.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
    validateBilling(stored(record), { auditedPeerId: peerId })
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
    validateBilling(stored(record), { auditedPeerId: peerId })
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
  validateBilling(stored(record), { auditedPeerId: peerId })
})
