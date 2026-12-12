import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { DEFAULT_BUYER_IDENTITY, getServiceMetadataId } from '@antseed/node'
import { GatewayStore, type ModelUsage } from '../../../gateway/store.js'
import { ATTRIBUTED_SPEND_PATH, SpendAttributionFeed } from '../../../proxy/spend-attribution.js'
import { COMPARABLE_PRICES_URL_ENV } from '../../../retail-prices.js'
import { directSavings, usageOutsideGateway } from './activity.js'

const oldModel = 'old-model'
const directModel = 'direct-model'
const oldHash = getServiceMetadataId(oldModel).toLowerCase()
const directHash = getServiceMetadataId(directModel).toLowerCase()
const gateway = { model: oldModel, amountUsdc: 1_000_000, inputTokens: 100, cachedInputTokens: 20, outputTokens: 30, requests: 2 }
const shared = { serviceIdHash: oldHash, amountUsdc: '1000000', inputTokens: '100', cachedInputTokens: '20', outputTokens: '30', requestCount: 2 }
const direct = { serviceIdHash: directHash, amountUsdc: '11000000', inputTokens: '120', cachedInputTokens: '10', outputTokens: '40', requestCount: 3 }

test('an old gateway-only model does not displace a different directly used model', () => {
  // Only the direct model is still advertised. The gateway keeps pricing the old one.
  const names = new Map([[directHash, directModel]])
  assert.deepEqual(usageOutsideGateway([direct], [gateway], names), [direct])
  assert.deepEqual(usageOutsideGateway([shared, direct], [gateway], names), [direct])
  assert.equal(names.get(directHash), directModel)
})

test('a model used both directly and through the gateway keeps only the direct remainder', () => {
  const names = new Map<string, string>()
  const buyer = { ...shared, serviceIdHash: oldHash.toUpperCase(), amountUsdc: '1500000', inputTokens: '140', cachedInputTokens: '27', outputTokens: '45', requestCount: 3 }
  assert.deepEqual(usageOutsideGateway([buyer], [gateway], names), [{
    serviceIdHash: buyer.serviceIdHash, amountUsdc: '500000', inputTokens: '40', cachedInputTokens: '7', outputTokens: '15', requestCount: 1,
  }])
  assert.equal(names.get(oldHash), oldModel, 'the stored name resolves the direct remainder without discovery')
  assert.equal(buyer.amountUsdc, '1500000', 'the lifetime totals are unchanged')
})

test('extra free requests retain their tokens even when the gateway counted all spend', () => {
  const buyer = { ...shared, inputTokens: '130', requestCount: 3 }
  assert.deepEqual(usageOutsideGateway([buyer], [gateway], new Map()), [{
    serviceIdHash: oldHash, amountUsdc: '0', inputTokens: '30', cachedInputTokens: '0', outputTokens: '0', requestCount: 1,
  }])
})

test('gateway usage ahead of the buyer never produces a negative remainder', () => {
  const buyer = { ...shared, amountUsdc: '500000', inputTokens: '80', cachedInputTokens: '10', outputTokens: '15', requestCount: 1 }
  assert.deepEqual(usageOutsideGateway([buyer], [gateway], new Map()), [])
})

function savingsFixture(t: TestContext, services: (typeof direct)[], rows: ModelUsage[], model: { id: string; name: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'direct-savings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  new GatewayStore(dir).close()
  t.mock.method(GatewayStore.prototype, 'usageByModelForKeys', () => rows)
  const previous = process.env[COMPARABLE_PRICES_URL_ENV]
  const catalog = 'https://prices.invalid/models'
  process.env[COMPARABLE_PRICES_URL_ENV] = catalog
  t.after(() => {
    if (previous === undefined) delete process.env[COMPARABLE_PRICES_URL_ENV]
    else process.env[COMPARABLE_PRICES_URL_ENV] = previous
  })
  const feed = new SpendAttributionFeed()
  t.after(() => feed.close())
  const state = { feed, catalogReads: 0, read: () => directSavings(dir, 12345) }
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.pathname === '/_antseed/buyer-usage') return Response.json({ ok: true, totals: { services } })
    if (url.pathname === ATTRIBUTED_SPEND_PATH) {
      const page = url.searchParams.get('pendingOnly') === '1'
        ? feed.pendingPage()
        : feed.page(Number(url.searchParams.get('after')), { ack: true })
      return Response.json({ ok: true, ...page })
    }
    if (url.href === catalog) {
      state.catalogReads += 1
      return Response.json({ data: [{ ...model, pricing: { prompt: '0.000002' } }] })
    }
    return new Response(null, { status: 404 })
  })
  return state
}

test('only unacknowledged gateway charges block direct savings', async (t) => {
  // Both gateway responses are logged, but only the first $0.50 has reached the ledger.
  const logged = { ...gateway, amountUsdc: 500_000 }
  const buyer = { ...shared, amountUsdc: '1500000', inputTokens: '1000100', requestCount: 3 }
  const fixture = savingsFixture(t, [buyer], [logged], { id: oldModel, name: 'Old Model' })
  const { feed } = fixture
  const charge = {
    requestId: 'request', buyerIdentity: DEFAULT_BUYER_IDENTITY, sellerPeerId: 'seller',
    amountUsdc: '500000', inputTokens: '50', cachedInputTokens: '10', outputTokens: '15', outputImages: '0',
  }
  feed.track(charge.requestId, 'request')
  feed.record(charge)
  feed.page(1, { ack: true })
  feed.record(charge)
  assert.equal(await fixture.read(), null, 'retry rather than cache $1 of direct spend')
  assert.equal(fixture.catalogReads, 0)
  assert.deepEqual(feed.pendingPage()?.events.map((event) => event.seq), [2], 'pricing does not acknowledge spend')

  // The gateway ingests and acknowledges the second charge without changing the response tokens.
  logged.amountUsdc += 500_000
  feed.page(2, { ack: true })
  assert.equal(feed.page(0).events.length, 2, 'both acknowledged charges are still retained')
  const savings = await fixture.read()
  assert.ok(savings && savings !== 'no-match')
  assert.deepEqual(savings, { pct: 75, actualUsd: 0.5, baselineUsd: 2, matchedServices: 1 })
  assert.equal(savings.actualUsd + logged.amountUsdc / 1_000_000, 1.5, 'the charge counts once')
})

test('buyer usage changing during the gateway read is retried instead of cached', async (t) => {
  const buyer = { ...direct }
  const fixture = savingsFixture(t, [buyer], [], { id: directModel, name: 'Direct Model' })
  t.mock.method(GatewayStore.prototype, 'usageByModelForKeys', () => {
    buyer.amountUsdc = '12000000'
    return []
  })
  assert.equal(await fixture.read(), null)
  assert.equal(fixture.catalogReads, 0)
})

test('historical direct-only usage resolves an exact retail catalog id or name without discovery', async (t) => {
  const model = { id: 'example/direct-model', name: 'Example: Direct Model' }
  const buyer = { ...direct, amountUsdc: '500000', inputTokens: '1000000', cachedInputTokens: '0', outputTokens: '0' }
  const fixture = savingsFixture(t, [buyer], [], model)
  for (const label of [model.id, model.name]) {
    buyer.serviceIdHash = getServiceMetadataId(label).toLowerCase()
    assert.deepEqual(await fixture.read(), { pct: 75, actualUsd: 0.5, baselineUsd: 2, matchedServices: 1 }, label)
  }
  assert.equal(fixture.catalogReads, 2, 'one catalog fetch per pricing read')
  buyer.serviceIdHash = directHash
  assert.equal(await fixture.read(), 'no-match', 'a canonicalized id is not an exact hash match')
})
