/**
 * The billing check against the real buyer proxy on this machine: `BuyerProxy` listens on a free loopback port with
 * its own temporary home and data dir, and its node is a stand-in that serves mock sellers in the three APIs. Each
 * seller signs its exchange with its own key; the stand-in verifies the ResponseAuth and stores it with the exact
 * preimages in a real `verification.db`, as the buyer's node does. The buyer's payments are signed by a real
 * `BuyerPaymentManager` on a channel per seller, whose spend events the proxy writes to its real spend feed. The check
 * reads both back through the readers `verifier run` opens.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { randomBytes } from 'node:crypto'
import { Wallet } from 'ethers'
import localPlugin from '@antseed/router-local'
import {
  BuyerPaymentManager,
  ChannelStore,
  createResponseAuthPayload,
  encodeHttpRequest,
  encodeHttpResponse,
  verifyResponseAuth,
  VerificationStorage,
  type Identity,
  type PeerInfo,
  type ServiceApiProtocol,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '@antseed/node'
import { BILLING_CHECK, BILLING_VERDICT, billingFlag } from '@antseed/node/payments'
import { BuyerProxy } from '../../../proxy/buyer-proxy.js'
import { createReferencePriceSource } from '../../../proxy/reference-prices.js'
import { NATIVE_PROTOCOL_ONLY_HEADER } from '../../../proxy/routing.js'
import { ConcurrencyLimiter } from '../../audit-concurrency.js'
import { inactiveChecks, noRecordEntries, validateNoRecord } from '../../audit-checks.js'
import { testsOfRun } from '../../audit-screens.js'
import { createReferenceRequestLimiter } from '../../model-reference.js'
import { loadBuyerProxySnapshot } from '../../model-run.js'
import { openResponseAuthReader } from '../../response-auth-reader.js'
import { openRequestSpendReader, verifierSpendTag } from '../../spend-reader.js'
import { projectBilling, raisedBillingBits } from '../../publish/projection.js'
import { fairUsageMicroUsd, judgeBillingCanary } from './billing-judge.js'
import { readSignedBillingUsage } from './billing-usage.js'
import { billingCanaryInput, createBillingScreen, measureBillingReference, summarizeBilling, validateBilling, type BillingV1 } from './billing.js'
import { MOCK_PRICES, mockPromptOf, mockReferenceAsk, mockSeller, sellerWallet, type MockSellerBehaviour } from './billing.test-support.js'

const CLAUDE = 'claude-sonnet-5'
const GPT = 'gpt-5'
const CAPTURE_HEADER = 'x-antseed-capture-response-auth-preimages'
/** Input billed above the prompt from call 2 on: within the cost tolerance at the fresh rate, above it at a near-free cached rate. */
const SPOOF_FLIP_INFLATION = 300
const NO_WAIT = { gapMs: () => 0, pause: async () => {} }

const MESSAGES: MockSellerBehaviour = { protocols: ['anthropic-messages'], cache: 'exact' }
const RESPONSES: MockSellerBehaviour = { protocols: ['openai-responses', 'openai-chat-completions'], cache: 'exact' }
const CHAT: MockSellerBehaviour = { protocols: ['openai-chat-completions'], cache: 'exact' }

let home = ''
let previousHome: string | undefined
before(async () => {
  // Nothing here may reach the user's own buyer: its home, its data dir and its port.
  home = await mkdtemp(join(tmpdir(), 'antseed-billing-e2e-'))
  previousHome = process.env['HOME']
  process.env['HOME'] = home
})
after(async () => {
  if (previousHome === undefined) delete process.env['HOME']
  else process.env['HOME'] = previousHome
  await rm(home, { recursive: true, force: true })
})

/** A seller's prices for a service, as its offer advertises them. */
interface Prices { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number }

interface Seller {
  behaviour: MockSellerBehaviour
  service: string
  /** Its offer's prices; `MOCK_PRICES` by default. */
  prices?: Prices
  /** The offers of the service, one per provider, each in its own APIs; one offer in `behaviour.protocols` by default. */
  offers?: ReadonlyArray<{ provider: string; protocols: ServiceApiProtocol[]; prices: Prices }>
  /** Peer-level default token prices (used when provider lookup misses); omitted by default. */
  peerDefaults?: Prices
  /** Headers the seller's responses carry beside the content type. */
  responseHeaders?: Record<string, string>
  /** The cost the buyer's payment manager is told for each of the seller's responses, against its fair cost. */
  claimRatio?: { numerator: bigint; denominator: bigint }
  /**
   * Another request to the same seller whose response is still owed (its cost frame lost) when this call of the
   * session `g1` is signed for: the payment manager signs both costs in this call's step.
   */
  owedBeside?: { calls: readonly number[]; costMicroUsd: bigint }
}

interface Exchange { peerId: string; path: string; headers: Record<string, string>; captured: boolean; statusCode: number }

/** The billing check of `audited` among `others`, through a real buyer proxy and its stores. */
async function auditThroughBuyer(audited: Seller, options: {
  others?: Seller[]
  reference?: Parameters<typeof mockReferenceAsk>[0]
  thinking?: { suppression: { overrides?: Record<string, unknown>; assistantPrefill?: string } | null; unsuppressed: boolean }
  /** Sent through the same buyer proxy once the check has run, before its record is validated. */
  alsoSend?: (proxyBaseUrl: string, peerId: string) => Promise<void>
} = {}) {
  const dataDir = await mkdtemp(join(home, 'buyer-'))
  const buyer = new Wallet(Wallet.createRandom().privateKey)
  const storage = new VerificationStorage(join(dataDir, 'verification.db'))
  const sellers = [audited, ...(options.others ?? [])].map((seller) => ({ seller, wallet: sellerWallet(), mock: mockSeller(seller.behaviour) }))
  const byPeer = new Map(sellers.map((entry) => [entry.wallet.peerId, entry]))
  const exchanges: Exchange[] = []
  const signatureFailures: string[] = []
  // The buyer's payments: a real payment manager with a channel per seller, offline (no chain is read for these).
  const channelStore = new ChannelStore(dataDir)
  const identityKey = randomBytes(32)
  const identityWallet = new Wallet(`0x${identityKey.toString('hex')}`)
  const identity = { peerId: identityWallet.address.slice(2).toLowerCase(), privateKey: identityKey, wallet: identityWallet } as unknown as Identity
  const payments = new BuyerPaymentManager(identity, {
    rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: `0x${'dd'.repeat(20)}`, channelsContractAddress: `0x${'cc'.repeat(20)}`,
    usdcAddress: `0x${'ee'.repeat(20)}`, identityRegistryAddress: `0x${'ff'.repeat(20)}`, chainId: 31337, defaultAuthDurationSecs: 3600,
    maxPerRequestUsdc: 1_000_000n, maxReserveAmountUsdc: 50_000_000n, dataDir,
  }, channelStore)
  payments.setSigner(Wallet.createRandom())
  const paymentMux = {
    sendSpendingAuth() {}, sendAuthAck() {}, sendPaymentRequired() {}, sendNeedAuth() {},
    onSpendingAuth() {}, onAuthAck() {}, onPaymentRequired() {}, onNeedAuth() {}, handleFrame() {},
  }
  const channels = new Map<string, Promise<string>>()
  const pricesOf = (seller: Seller): Prices => seller.prices ?? seller.offers?.[0]?.prices ?? MOCK_PRICES
  const channelOf = (peerId: string) => {
    let channel = channels.get(peerId)
    if (!channel) channels.set(peerId, channel = payments.authorizeSpending(peerId, paymentMux as never, 10_000n, pricesOf(byPeer.get(peerId)!.seller)))
    return channel
  }
  const conversations = new Map<string, { index: number; calls: number }>()

  const offersOf = (seller: Seller) => seller.offers ?? [{ provider: 'mock', protocols: seller.behaviour.protocols as ServiceApiProtocol[], prices: pricesOf(seller) }]
  const peers: PeerInfo[] = sellers.map(({ seller, wallet }) => ({
    peerId: wallet.peerId as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: offersOf(seller).map((offer) => offer.provider),
    onChainReputationScore: 80,
    displayName: 'Example Seller',
    providerPricing: Object.fromEntries(offersOf(seller).map((offer) => [offer.provider, { defaults: { ...offer.prices } }])),
    providerServiceApiProtocols: Object.fromEntries(offersOf(seller).map((offer) => [offer.provider, { services: { [seller.service]: offer.protocols } }])),
    ...(seller.peerDefaults ? {
      defaultInputUsdPerMillion: seller.peerDefaults.inputUsdPerMillion,
      defaultOutputUsdPerMillion: seller.peerDefaults.outputUsdPerMillion,
      ...(seller.peerDefaults.cachedInputUsdPerMillion !== undefined ? { defaultCachedInputUsdPerMillion: seller.peerDefaults.cachedInputUsdPerMillion } : {}),
    } : {}),
  }))

  // The buyer's node: it reaches a seller, which answers and signs; it checks the ResponseAuth and stores it.
  const node = Object.assign(new EventEmitter(), {
    getChannelBinding: () => 'c'.repeat(64),
    router: { allowsPeerForPolicy: () => true, onResult: () => {} },
    buyerIdentities: () => [{ name: 'default', address: buyer.address }],
    sendRequest: async (peer: PeerInfo, request: SerializedHttpRequest, sendOptions?: { captureResponseAuthPreimages?: boolean }) => {
      const entry = byPeer.get(peer.peerId)!
      const answer = entry.mock.serve(request.path, request.body)
      const response: SerializedHttpResponse = {
        requestId: request.requestId,
        statusCode: answer.statusCode,
        headers: { 'content-type': 'application/json', ...entry.seller.responseHeaders },
        body: new TextEncoder().encode(JSON.stringify(answer.body)),
      }
      exchanges.push({
        peerId: peer.peerId,
        path: request.path,
        headers: { ...request.headers },
        captured: sendOptions?.captureResponseAuthPreimages === true,
        statusCode: answer.statusCode,
      })
      const channelId = `0x${'cc'.repeat(32)}`
      const payload = createResponseAuthPayload({
        request,
        response,
        buyerPeerId: buyer.address,
        sellerPeerId: entry.wallet.peerId,
        advertisedService: entry.seller.service,
        provider: 'mock',
        responseStartedAt: Date.now(),
        responseCompletedAt: Date.now(),
        channelId,
      }, entry.wallet.signer)
      const verification = verifyResponseAuth(payload, {
        request, response, buyerPeerId: buyer.address, sellerPeerId: peer.peerId, advertisedService: entry.seller.service, channelId,
      })
      if (!verification.valid) signatureFailures.push(verification.reason ?? 'invalid')
      const requestPreimage = sendOptions?.captureResponseAuthPreimages ? encodeHttpRequest(request) : null
      const responsePreimage = sendOptions?.captureResponseAuthPreimages ? encodeHttpResponse(response) : null
      storage.insertResponseAuth({
        ...payload, receivedAt: Date.now(), verified: verification.valid, verificationError: verification.reason ?? null, requestPreimage, responsePreimage,
      })
      // The buyer's payment manager is told the response's cost (its usage at the seller's prices, or a multiple of it for a
      // seller with a claim ratio) and signs the channel's next step, which covers every response still owed to the seller.
      const usage = requestPreimage && responsePreimage && answer.statusCode === 200 ? readSignedBillingUsage(requestPreimage, responsePreimage) : null
      if (usage) {
        await channelOf(peer.peerId)
        const fair = fairUsageMicroUsd(usage, pricesOf(entry.seller))
        const cost = entry.seller.claimRatio ? (fair * entry.seller.claimRatio.numerator) / entry.seller.claimRatio.denominator : fair
        payments.recordDeliveredResponse(peer.peerId, request.requestId, { costUsdc: cost })
        // The audited seller's first conversation is the session g1: count its calls by the nonce leading its system prompt.
        const lead = `${peer.peerId}:${mockPromptOf(request.path, request.body)?.pieces[0]?.slice(0, 32) ?? ''}`
        let conversation = conversations.get(lead)
        if (!conversation) conversations.set(lead, conversation = { index: [...conversations.keys()].filter((key) => key.startsWith(`${peer.peerId}:`)).length, calls: 0 })
        conversation.calls += 1
        const owed = entry.seller.owedBeside
        if (owed && peer.peerId === sellers[0]!.wallet.peerId && conversation.index === 0 && owed.calls.includes(conversation.calls)) {
          // Another request's response, its cost frame lost: still owed when this one is signed for.
          payments.recordDeliveredResponse(peer.peerId, `other-${request.requestId}`, { costUsdc: owed.costMicroUsd })
        }
        await payments.signPerRequestAuth(peer.peerId, {
          inputBytes: request.body, outputBytes: response.body, sellerClaimedCost: cost,
          reportedInputTokens: BigInt(usage.totalInput), reportedCachedInputTokens: BigInt(usage.cachedRead), reportedOutputTokens: BigInt(usage.outputTokens),
          service: entry.seller.service, requestId: request.requestId,
        } as never)
      }
      return response
    },
  })

  payments.setSpendListener((event) => node.emit('payment:spend', event))

  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir,
    node: node as never,
    referencePrices: createReferencePriceSource({ fetchPrices: async () => null }),
  })
  ;(proxy as any)._getPeers = async () => peers
  ;(proxy as any)._cachedPeers = peers
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  ;(proxy as any)._mergeStateFile = async () => {}
  const server = (proxy as any)._server as import('node:http').Server
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  assert.notEqual(port, 8377)

  const responseAuthReader = await openResponseAuthReader({ dataDir, timeoutMs: 5_000 })
  const spendReader = await openRequestSpendReader({ dataDir, timeoutMs: 5_000 })
  const ask = mockReferenceAsk(options.reference)
  const spendTag = verifierSpendTag('local-buyer-run')
  try {
    const screen = createBillingScreen<null>({
      ...NO_WAIT,
      sellers: sellers.map(({ seller, wallet }) => ({ peerId: wallet.peerId, service: seller.service, protocols: seller.behaviour.protocols })),
      reference: async (_settings, sanitizeProvider) => measureBillingReference({ ask, sanitizeProvider }),
      askAnswers: () => ask,
      proxyBaseUrl: `http://127.0.0.1:${port}`,
      responseAuthReader,
      limiter: new ConcurrencyLimiter(4),
      ...(spendReader ? { spendReader } : {}),
      spendTag,
    })
    const peerId = sellers[0]!.wallet.peerId
    const record = await screen.check(
      { peerId, service: audited.service, serviceAliases: [], protocols: audited.behaviour.protocols, pricing: pricesOf(audited) },
      null,
      options.thinking ?? { suppression: null, unsuppressed: false },
    )
    const probes = exchanges.length
    await options.alsoSend?.(`http://127.0.0.1:${port}`, peerId)
    const after = exchanges.splice(probes)
    const stored = JSON.parse(JSON.stringify(record)) as BillingV1
    validateBilling(stored, { auditedPeerId: peerId, auditedService: audited.service })
    return { record, peerId, exchanges: exchanges.filter((exchange) => exchange.peerId === peerId), all: exchanges, after, signatureFailures, spendFeed: spendReader !== null }
  } finally {
    responseAuthReader.close()
    spendReader?.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    ;(proxy as any)._spendAttribution.close()
    storage.close()
    channelStore.close()
  }
}

const codes = (record: BillingV1): string[] => record.judgement?.findings.map((finding) => finding.code) ?? []

/** What every exchange through the real proxy must hold: preimages captured, the local headers stripped, signatures good. */
function assertTransport(result: Awaited<ReturnType<typeof auditThroughBuyer>>, path: string): void {
  assert.deepEqual(result.signatureFailures, [])
  assert.ok(result.all.every((exchange) => exchange.captured), 'every request asks the node for the exact preimages')
  for (const exchange of result.all) {
    for (const local of [CAPTURE_HEADER, 'x-antseed-pin-peer', 'x-antseed-request-id', 'x-antseed-attribution-tag', NATIVE_PROTOCOL_ONLY_HEADER]) {
      assert.equal(exchange.headers[local], undefined, `${local} reached the seller`)
    }
  }
  assert.ok(result.exchanges.every((exchange) => exchange.path === path), result.exchanges.map((exchange) => exchange.path).join(','))
  assert.ok(result.spendFeed, 'the buyer proxy wrote its spend feed')
}

test('local buyer: an honest Messages seller is probed on /v1/messages, signs every answer, is paid its usage and is clean', async () => {
  const result = await auditThroughBuyer({ behaviour: MESSAGES, service: CLAUDE })
  assertTransport(result, '/v1/messages')
  assert.equal(result.exchanges.length, 23)
  assert.ok(result.exchanges.every((exchange) => exchange.headers['anthropic-version'] === '2023-06-01'))
  assert.equal(result.record.variant, 'messages+cc')
  assert.equal(result.record.outcome, 'clean', result.record.reason ?? '')
  assert.ok(result.record.judgement!.cache.h! >= 0.9, `h ${result.record.judgement!.cache.h}`)
  // Every payment came from the proxy's own spend feed, and none is above the usage.
  assert.equal(result.record.judgement!.paid.checked, 23)
  assert.deepEqual(result.record.judgement!.paid.flagged, [])
  assert.equal(summarizeBilling(result.record).path, '/v1/messages')
})

test('local buyer: an honest Responses seller is probed on /v1/responses with store false and a cache key, clean', async () => {
  const result = await auditThroughBuyer({ behaviour: RESPONSES, service: GPT })
  assertTransport(result, '/v1/responses')
  assert.equal(result.record.variant, 'responses+key')
  assert.equal(result.record.outcome, 'clean', result.record.reason ?? '')
  const warm = result.record.sessions[0]!.calls[1]!
  assert.ok(warm.usage!.cachedRead > 0 && warm.usage!.cachedRead < warm.usage!.totalInput)
  assert.equal(result.record.judgement!.paid.checked, 23)
})

test('local buyer: a Chat-only Claude seller that refuses breakpoints with HTTP 400 is asked again without them, clean', async () => {
  const result = await auditThroughBuyer({ behaviour: { ...CHAT, rejectChatCacheControl: true }, service: CLAUDE })
  assertTransport(result, '/v1/chat/completions')
  assert.equal(result.exchanges.length, 24)
  assert.equal(result.exchanges[0]!.statusCode, 400)
  assert.equal(result.record.sessions[0]!.refused?.statusCode, 400)
  assert.ok(result.record.sessions.every((session) => session.breakpointsDropped && session.variant === 'chat'))
  assert.equal(result.record.outcome, 'clean', result.record.reason ?? '')
})

test('local buyer: a seller whose upstream adds a fixed 3,000-token prompt the reference has too is clean', async () => {
  const result = await auditThroughBuyer({ behaviour: { ...MESSAGES, preamble: 3_000 }, service: CLAUDE }, { reference: { preamble: 3_000 } })
  assertTransport(result, '/v1/messages')
  assert.equal(result.record.sessions[0]!.calls[0]!.usage!.cachedRead, 3_000)
  assert.equal(result.record.outcome, 'clean', result.record.reason ?? '')
  assert.ok(!codes(result.record).includes('FIRST_CALL_READ'))
})

test('local buyer: a seller billing input above the prompt is a flag (INFLATED_INPUT), backed by another seller', async () => {
  const result = await auditThroughBuyer(
    { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 }, service: CLAUDE },
    { others: [{ behaviour: CHAT, service: CLAUDE }] },
  )
  assertTransport(result, '/v1/messages')
  assert.equal(result.record.outcome, 'flag', result.record.reason ?? '')
  assert.ok(result.record.judgement!.diffFindings.includes('INFLATED_INPUT'))
  assert.equal(result.record.crowd?.backers.length, 1)
})

test('local buyer: a Chat seller billing output above its short answers is a flag (OUTPUT_INFLATED)', async () => {
  // Chat calls carry the seller's thinking setting, so output that itemises no reasoning is judged.
  const result = await auditThroughBuyer(
    { behaviour: { ...CHAT, inflateOutputTo: 30 }, service: GPT },
    { others: [{ behaviour: CHAT, service: GPT }], thinking: { suppression: { overrides: { reasoning_effort: 'none' } }, unsuppressed: false } },
  )
  assertTransport(result, '/v1/chat/completions')
  assert.equal(result.record.variant, 'chat')
  assert.equal(result.record.outcome, 'flag', result.record.reason ?? '')
  assert.ok(result.record.judgement!.diffFindings.includes('OUTPUT_INFLATED'))
})

test('local buyer: a seller that reads its cache past the edits is a flag (READ_PAST_EDIT), x1#4 among them', async () => {
  const result = await auditThroughBuyer(
    { behaviour: { ...MESSAGES, cache: 'blind' }, service: CLAUDE },
    { others: [{ behaviour: CHAT, service: CLAUDE }] },
  )
  assertTransport(result, '/v1/messages')
  assert.equal(result.record.outcome, 'flag', result.record.reason ?? '')
  const pastEdit = result.record.judgement!.findings.find((finding) => finding.code === 'READ_PAST_EDIT')!
  assert.ok(pastEdit.calls.includes('x1#4'), pastEdit.calls.join(','))
  assert.equal(result.record.judgement!.cache.verdict, 'impossible-usage')
})

test('local buyer: a payment above the signed usage, signed by the real payment manager, is reported (PAID_ABOVE_USAGE) and never a flag', async () => {
  const result = await auditThroughBuyer({ behaviour: MESSAGES, service: CLAUDE, claimRatio: { numerator: 139n, denominator: 100n } })
  assertTransport(result, '/v1/messages')
  const judgement = result.record.judgement!
  assert.equal(judgement.paid.checked, 23)
  assert.ok(judgement.paid.flagged.length >= 2)
  assert.ok(judgement.findings.some((finding) => finding.code === 'PAID_ABOVE_USAGE'))
  assert.equal(result.record.outcome, 'clean', result.record.reason ?? '')
  assert.deepEqual(judgement.diffFindings, [])
})

test('local buyer: an honest seller whose channel step also pays another request still owed to it is clean, not PAID_ABOVE_USAGE DIFF or CLAIM_OVERCHARGE', async () => {
  // Two requests to one seller overlap: the other's cost frame is lost, so the payment manager signs both costs in
  // the step of the audit's call, and the spend feed records that step under the audit's request.
  const result = await auditThroughBuyer({ behaviour: MESSAGES, service: CLAUDE, owedBeside: { calls: [2, 5], costMicroUsd: 900n } })
  assertTransport(result, '/v1/messages')
  const judgement = result.record.judgement!
  assert.deepEqual(judgement.paid.flagged, ['g1#2', 'g1#5'])
  assert.ok(judgement.findings.some((finding) => finding.code === 'PAID_ABOVE_USAGE'))
  assert.equal(result.record.outcome, 'clean', result.record.reason ?? '')
  assert.deepEqual(judgement.diffFindings, [])
  const billingSummary = { diffFindings: judgement.diffFindings, findings: judgement.findings.map((finding) => finding.code) }
  const readings = [
    { check: 'billing' as const, subject: 'billing' as const, outcome: 'pass' as const },
    { check: 'input-overhead' as const, subject: 'billing' as const, outcome: 'pass' as const },
  ]
  assert.equal(raisedBillingBits({ readings, billing: billingSummary }) & billingFlag(BILLING_CHECK.CLAIM_OVERCHARGE), 0)
  const projected = projectBilling({
    readings,
    billing: billingSummary,
    checks: [
      { enabled: true, penaltyBps: 1_000 },
      { enabled: true, penaltyBps: 5_000 },
      { enabled: true, penaltyBps: 5_000 },
      { enabled: true, penaltyBps: 0 },
      { enabled: true, penaltyBps: 5_000 },
      { enabled: true, penaltyBps: 5_000 },
    ],
  })
  assert.equal(projected.verdict, BILLING_VERDICT.CLEAN)
  assert.equal(projected.flags, 0)
})

test('local buyer: a backing seller that speaks Messages only is asked in Messages, and the inflating seller\'s flag holds on its JSON round trip', async () => {
  const result = await auditThroughBuyer(
    { behaviour: { ...MESSAGES, inflateInput: 1_500, inflateFrom: 2 }, service: CLAUDE },
    { others: [{ behaviour: MESSAGES, service: CLAUDE }] },
  )
  assertTransport(result, '/v1/messages')
  assert.equal(result.record.outcome, 'flag', result.record.reason ?? '')
  assert.equal(result.record.crowd?.backers.length, 1)
  assert.equal(result.record.crowd!.backers[0]!.request.variant, 'messages+cc')
})

test('local buyer: a cached-input price in the seller\'s response headers never stands in for an offer that has none', async () => {
  // The offer has no cached-input rate, so the buyer charges cache hits at the fresh rate. The seller's responses claim
  // a deep cache discount, which would make the input it bills above the prompt weigh far more against a smaller bill.
  const fresh: Prices = { inputUsdPerMillion: 2, outputUsdPerMillion: 10 }
  const result = await auditThroughBuyer(
    {
      behaviour: { ...MESSAGES, inflateInput: SPOOF_FLIP_INFLATION, inflateFrom: 2 },
      service: CLAUDE,
      prices: fresh,
      responseHeaders: { 'x-antseed-cached-input-usd-per-million': '0.01' },
    },
    { others: [{ behaviour: CHAT, service: CLAUDE }] },
  )
  assertTransport(result, '/v1/messages')
  const calls = result.record.sessions.flatMap((session) => session.calls)
  assert.equal(calls.length, 23)
  assert.deepEqual(
    calls.filter((call) => call.prices?.cachedInputUsdPerMillion !== undefined || call.attemptCosts.some((cost) => cost.cachedInputUsdPerMillion !== undefined))
      .map((call) => [call.call, call.prices?.cachedInputUsdPerMillion]),
    [],
    'the seller\'s cached-input price reached the record',
  )
  assert.ok(calls.every((call) => call.prices?.inputUsdPerMillion === 2 && call.prices.outputUsdPerMillion === 10))
  // Judged at the rate the buyer charges: the same verdict as with every cached price taken off the calls.
  const atFreshRate = JSON.parse(JSON.stringify(result.record)) as BillingV1
  for (const call of atFreshRate.sessions.flatMap((session) => session.calls)) {
    if (call.prices) delete call.prices.cachedInputUsdPerMillion
    for (const cost of call.attemptCosts) delete cost.cachedInputUsdPerMillion
  }
  const expected = judgeBillingCanary(billingCanaryInput(atFreshRate))
  assert.equal(result.record.judgement!.bill.fairInputMicroUsd, expected.bill.fairInputMicroUsd)
  assert.equal(expected.outcome, 'clean', expected.reason ?? '')
  assert.equal(result.record.outcome, 'clean', result.record.reason ?? '')
})

test('local buyer: billing probes stay on the API the check chose, though the seller offers the model cheaper over another API', async () => {
  // One seller, one model: Responses at $2/$4 and Chat Completions at $1/$2. Normal routing picks the cheaper offer and
  // translates; the check judges Responses exchanges, so its probes must reach the seller as Responses requests.
  const result = await auditThroughBuyer(
    {
      behaviour: RESPONSES,
      service: GPT,
      prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
      offers: [
        { provider: 'mock-responses', protocols: ['openai-responses'], prices: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
        { provider: 'mock-chat', protocols: ['openai-chat-completions'], prices: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
      ],
    },
    {
      // A request of the buyer's own client, pinned to the same seller, without the check's header.
      alsoSend: async (proxyBaseUrl, peerId) => {
        const answer = await fetch(`${proxyBaseUrl}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-antseed-pin-peer': peerId },
          body: JSON.stringify({ model: GPT, input: [{ role: 'user', content: 'Reply with OK.' }], max_output_tokens: 16, store: false }),
        })
        await answer.arrayBuffer()
        assert.equal(answer.status, 200)
      },
    },
  )
  assert.equal(result.record.variant, 'responses+key')
  assertTransport(result, '/v1/responses')
  const calls = result.record.sessions.flatMap((session) => session.calls)
  assert.equal(calls.length, 23)
  assert.ok(calls.every((call) => call.usage !== null))
  assert.equal(result.record.outcome, 'clean', result.record.reason ?? '')
  // Normal requests still go to the cheaper offer, translated.
  assert.deepEqual(result.after.map((exchange) => exchange.path), ['/v1/chat/completions'])
})

test('local buyer: pinned native billing probes enforce the buyer policy price cap against the dispatched native offer while ordinary pinned requests still use the cheaper offer', async () => {
  // One seller, one model: Chat Completions at $1/$2 (within the buyer's $2/$4 cap) and Messages at $5/$20 (above it).
  const dataDir = await mkdtemp(join(home, 'buyer-'))
  const wallet = sellerWallet()
  const peers: PeerInfo[] = [{
    peerId: wallet.peerId as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['mock-chat', 'mock-messages'],
    onChainReputationScore: 80,
    displayName: 'Example Seller',
    providerPricing: {
      'mock-chat': { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
      'mock-messages': { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 20 } },
    },
    providerServiceApiProtocols: {
      'mock-chat': { services: { [CLAUDE]: ['openai-chat-completions'] } },
      'mock-messages': { services: { [CLAUDE]: ['anthropic-messages'] } },
    },
  }]
  const router = await localPlugin.createRouter({ ANTSEED_MAX_PRICING_JSON: JSON.stringify({ defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } }) })
  const dispatched: Array<{ path: string; provider: string | undefined }> = []
  const node = Object.assign(new EventEmitter(), {
    getChannelBinding: () => 'c'.repeat(64),
    router,
    buyerIdentities: () => [],
    sendRequest: async (_peer: PeerInfo, request: SerializedHttpRequest): Promise<SerializedHttpResponse> => {
      dispatched.push({ path: request.path, provider: request.headers['x-antseed-provider'] })
      const body = request.path === '/v1/messages'
        ? {
          id: 'msg_1', type: 'message', role: 'assistant', model: CLAUDE, content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 },
        }
        : {
          id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: CLAUDE,
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
        }
      return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify(body)) }
    },
  })
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir,
    node: node as never,
    referencePrices: createReferencePriceSource({ fetchPrices: async () => null }),
  })
  ;(proxy as any)._getPeers = async () => peers
  ;(proxy as any)._cachedPeers = peers
  ;(proxy as any)._cacheLastUpdatedAtMs = Date.now()
  ;(proxy as any)._mergeStateFile = async () => {}
  const server = (proxy as any)._server as import('node:http').Server
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  assert.notEqual(port, 8377)
  const send = async (headers: Record<string, string>) => {
    const answer = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-antseed-pin-peer': wallet.peerId, ...headers },
      body: JSON.stringify({ model: CLAUDE, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with OK.' }] }),
    })
    return { status: answer.status, body: await answer.text() }
  }
  try {
    // The billing probe stays on the Messages offer, which the buyer's price policy refuses: nothing reaches the seller.
    const probe = await send({ [NATIVE_PROTOCOL_ONLY_HEADER]: '1' })
    assert.equal(probe.status, 502, probe.body)
    assert.deepEqual(dispatched, [])
    // The buyer's own pinned request still goes to the cheaper Chat offer, translated.
    const ordinary = await send({})
    assert.equal(ordinary.status, 200, ordinary.body)
    assert.deepEqual(dispatched, [{ path: '/v1/chat/completions', provider: 'mock-chat' }])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    ;(proxy as any)._spendAttribution?.close()
  }
})

test('local buyer reports the mixed-case provider tariff the buyer actually meters, executes spend lookup, and reaches the right billing verdict', async () => {
  const paidTariff: Prices = { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.01 }
  let telemetryHeaders: Record<string, string | null> | null = null
  const result = await auditThroughBuyer(
    {
      behaviour: { ...MESSAGES, inflateInput: SPOOF_FLIP_INFLATION, inflateFrom: 2 },
      service: CLAUDE,
      offers: [{ provider: 'Anthropic', protocols: ['anthropic-messages'], prices: paidTariff }],
      peerDefaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 },
      claimRatio: { numerator: 2n, denominator: 1n },
    },
    {
      others: [{ behaviour: CHAT, service: CLAUDE }],
      alsoSend: async (proxyBaseUrl, peerId) => {
        const res = await fetch(`${proxyBaseUrl}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-antseed-pin-peer': peerId },
          body: JSON.stringify({ model: CLAUDE, max_tokens: 16, system: [{ type: 'text', text: 'Reply briefly.' }], messages: [{ role: 'user', content: 'Reply with OK.' }] }),
        })
        const bodyText = await res.text()
        assert.equal(res.status, 200, bodyText)
        telemetryHeaders = {
          provider: res.headers.get('x-antseed-provider'),
          input: res.headers.get('x-antseed-input-usd-per-million'),
          output: res.headers.get('x-antseed-output-usd-per-million'),
          cached: res.headers.get('x-antseed-cached-input-usd-per-million'),
        }
      },
    },
  )
  assertTransport(result, '/v1/messages')
  assert.deepEqual(telemetryHeaders, {
    provider: 'Anthropic',
    input: String(paidTariff.inputUsdPerMillion),
    output: String(paidTariff.outputUsdPerMillion),
    cached: String(paidTariff.cachedInputUsdPerMillion),
  })
  assert.equal(result.record.judgement!.paid.checked, 23)
  assert.equal(result.record.judgement!.paid.flagged.length, 23)
  assert.ok(codes(result.record).includes('PAID_ABOVE_USAGE'), JSON.stringify(result.record.judgement!.findings))
  assert.equal(result.record.outcome, 'flag', result.record.reason ?? '')
  assert.ok(result.record.judgement!.diffFindings.includes('INFLATED_INPUT'), JSON.stringify(result.record.judgement!.diffFindings))
})

test('mixed-version guard: an older buyer without nativeProtocolOnly support dispatches 0 billing probes and records billing inactive with run cause', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-mixed-version-buyer-'))
  const dispatched: Array<{ path: string; body: string }> = []
  // Older buyer stub: serves /_antseed/status WITHOUT nativeProtocolOnly and simulates translating
  // /v1/responses probes onto a cheaper Chat route if any billing probe ever reaches it.
  const olderBuyer = createServer((req, res) => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && url === '/_antseed/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, dhtNodeCount: 4, peerCount: 1, discovering: false }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      dispatched.push({ path: url, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'chatcmpl-old', choices: [{ message: { role: 'assistant', content: '1' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 1 } }))
    })
  })
  await new Promise<void>((resolve) => olderBuyer.listen(0, '127.0.0.1', resolve))
  const { port } = olderBuyer.address() as AddressInfo
  const sellerPeerId = 'cc'.repeat(20)
  try {
    await writeFile(join(dataDir, 'buyer.state.json'), JSON.stringify({
      state: 'connected',
      pid: process.pid,
      port,
      discoveredPeers: [{
        peerId: sellerPeerId,
        displayName: 'Dual-API Seller',
        lastSeen: Date.now(),
        providers: ['openai-responses', 'openai-chat'],
        providerPricing: {
          'openai-responses': { defaults: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 }, services: { [GPT]: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } } },
          'openai-chat': { defaults: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 }, services: { [GPT]: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 } } },
        },
        providerServiceApiProtocols: {
          'openai-responses': { services: { [GPT]: ['openai-responses'] } },
          'openai-chat': { services: { [GPT]: ['openai-chat-completions'] } },
        },
      }],
    }))
    const snapshot = await loadBuyerProxySnapshot(dataDir)
    assert.equal((snapshot as { nativeProtocolOnly?: boolean }).nativeProtocolOnly, false, 'older buyer without capability flag must report nativeProtocolOnly === false')

    const runFiles = new Map<string, unknown>()
    const warnings: string[] = []
    const screensOf = await testsOfRun({
      epoch: '1',
      epochDir: dataDir,
      runId: 'mixed-version-run',
      auditor: async () => '0x0000000000000000000000000000000000000001',
      ownLimiters: { reference: () => createReferenceRequestLimiter(undefined), seller: () => new ConcurrencyLimiter(2) },
      warn: (line) => warnings.push(line),
    }, { tokenizerPrecheck: false, outputChecks: false, flips: false, billing: true })
    const screens = screensOf({
      model: GPT,
      sellers: [{ peerId: sellerPeerId, service: GPT, protocols: ['openai-responses', 'openai-chat-completions'] }],
      seller: {
        proxyBaseUrl: snapshot.baseUrl,
        responseAuthReader: { async waitForVerified() { return { requestId: 'none', status: 'missing', responseAuth: null, signedPreimages: null, failureReason: 'missing' } }, close() {} },
        limiter: new ConcurrencyLimiter(2),
        requestTimeoutMs: 5_000,
        ...((snapshot as { nativeProtocolOnly?: boolean }).nativeProtocolOnly !== undefined
          ? { nativeProtocolOnly: (snapshot as { nativeProtocolOnly?: boolean }).nativeProtocolOnly }
          : {}),
      } as never,
      reference: {
        inputTokens: async () => ({ upstream: { name: 'mock' } as never, oneProvider: true, results: [] }),
        replies: async (_bank, asks) => {
          const count = 'bodies' in asks ? asks.bodies.length : asks.contents.length
          return {
            upstream: { name: 'mock' } as never,
            oneProvider: true,
            provenOneProvider: true,
            results: Array.from({ length: count }, () => ({
              requestBody: new Uint8Array(),
              askedBody: new Uint8Array(),
              response: {
                requestId: 'ref',
                statusCode: 200,
                headers: {},
                body: new TextEncoder().encode(JSON.stringify({ choices: [{ message: { content: '1' } }], usage: { prompt_tokens: 100, completion_tokens: 1 } })),
              },
              provider: 'Provider-A',
              failure: null,
              tries: 1,
              rateLimited: 0,
            })),
          }
        },
      },
      limiters: { reference: createReferenceRequestLimiter(undefined) },
      report: {
        reference: (check, rec) => { runFiles.set(`${check}-reference.json`, rec) },
        file: async (name, content) => { runFiles.set(name, content) },
        warn: (line) => warnings.push(line),
        note: () => {},
      },
    })
    // If a billing screen was mistakenly built, running it will dispatch paid billing probes to the older buyer.
    if (screens.billing) {
      await screens.billing.check(
        { peerId: sellerPeerId, service: GPT, serviceAliases: [], protocols: ['openai-responses', 'openai-chat-completions'], pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } },
        { referenceModel: GPT, queryProfile: { temperature: 0 } } as never,
        { suppression: null, unsuppressed: true },
      )
    }
    assert.equal(dispatched.length, 0, `expected 0 billing probes dispatched to older buyer, got ${dispatched.length}`)
    assert.equal(screens.billing, undefined, 'billing screen must not run against an older buyer')
    assert.ok(warnings.some((line) => /restart/i.test(line) && /native-only billing probes/i.test(line)), `expected operator restart warning, got: ${JSON.stringify(warnings)}`)
    const noRecord = await noRecordEntries({
      records: {},
      screened: (slot) => screens[slot] != null,
      read: async (name) => runFiles.get(name) ?? null,
      confirming: [],
    })
    const billingEntry = noRecord.find((entry) => entry.slot === 'billing')
    assert.deepEqual(billingEntry, { slot: 'billing', reason: 'the running buyer does not support native-only billing probes' })
    const evidence = { reference: { referenceModel: GPT }, noRecord }
    assert.doesNotThrow(() => validateNoRecord(evidence))
    const inactive = inactiveChecks(evidence).find((entry) => entry.check === 'billing')
    assert.deepEqual(inactive, { check: 'billing', cause: 'run', reason: 'the running buyer does not support native-only billing probes' })
  } finally {
    await new Promise<void>((resolve) => olderBuyer.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('local buyer /_antseed/status advertises nativeProtocolOnly capability for compat 6 verifiers', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-status-cap-'))
  const node = Object.assign(new EventEmitter(), {
    dhtNodeCount: 3,
    getActiveBuyerChannels: () => [],
    getAllBuyerChannels: () => [],
  })
  const proxy = new BuyerProxy({
    adaptiveRouting: { spreadTolerance: 0, explorationRate: 0 },
    port: 0,
    dataDir,
    node: node as never,
    referencePrices: createReferencePriceSource({ fetchPrices: async () => null }),
  })
  ;(proxy as any)._mergeStateFile = async () => {}
  const server = (proxy as any)._server as import('node:http').Server
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    const res = await fetch(`http://127.0.0.1:${port}/_antseed/status`)
    assert.equal(res.status, 200)
    const status = await res.json() as { ok?: boolean; nativeProtocolOnly?: unknown }
    assert.equal(status.ok, true)
    assert.equal(status.nativeProtocolOnly, true)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    ;(proxy as any)._spendAttribution?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
