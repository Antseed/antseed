import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildStatement, fetchSettlements, periodBounds, periodsSince, statementReference } from './statements.js'

const response = (body: unknown, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

test('periods are UTC calendar months', () => {
  assert.deepEqual(periodBounds('2026-12'), { from: Date.UTC(2026, 11, 1), to: Date.UTC(2027, 0, 1) })
  assert.equal(periodBounds('2026-13'), null)
  assert.equal(periodBounds('26-01'), null)
  assert.deepEqual(periodsSince(Date.UTC(2026, 9, 31, 23), Date.UTC(2027, 0, 2)), ['2027-01', '2026-12', '2026-11', '2026-10'])
  assert.deepEqual(periodsSince(Date.UTC(2020, 0, 1), Date.UTC(2027, 0, 2), 2), ['2027-01', '2026-12'])
  assert.equal(statementReference('2026-10', 'ws_ab12cd34'), 'PS-2026-10-12CD34')
})

test('settlements are read page by page and merged per seller and transaction', async () => {
  const pages = [
    { items: [
      { txHash: '0xAA', seller: '0xS1', channelId: '0xC1', amountUsdc: '100', timestamp: 10 },
      { txHash: '0xaa', seller: '0xs1', channelId: '0xc2', amountUsdc: '50', timestamp: 10 }, // the same transaction settled another channel
    ], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
    { items: [{ txHash: '0xbb', seller: '0xs2', amountUsdc: '7', timestamp: 20 }], pageInfo: { hasNextPage: false, endCursor: null } },
  ]
  const asked: Array<Record<string, unknown>> = []
  const settlements = await fetchSettlements('https://explorer.test/', '0xBUYER', 1_000, 2_500, async (input, init) => {
    assert.equal(String(input), 'https://explorer.test/graphql')
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> }
    assert.match(query, /settlements: settlementVolumes\(where: \{ buyer: \$buyer, timestamp_gte: \$from, timestamp_lt: \$to, deltaUsdc_gt: "0" \}/)
    assert.match(query, /amountUsdc: deltaUsdc/)
    asked.push(variables)
    const meta = asked.length === 1 ? { _meta: { status: { base: { id: 8453, block: { number: 5, timestamp: 3 } } } } } : {}
    return response({ data: { ...meta, settlements: pages[asked.length - 1] } })
  })
  assert.deepEqual(asked.map((variables) => [variables['buyer'], variables['from'], variables['to'], variables['after']]), [['0xbuyer', 1, 3, null], ['0xbuyer', 1, 3, 'c1']])
  assert.deepEqual(settlements, {
    settlements: [
      { seller: '0xs1', channelId: '0xc1', txHash: '0xaa', time: 10_000, amountUsdc: 150 },
      { seller: '0xs2', channelId: null, txHash: '0xbb', time: 20_000, amountUsdc: 7 },
    ],
    indexed: [{ chainId: 8453, at: 3_000 }],
  })
  await assert.rejects(fetchSettlements('https://explorer.test', '0xb', 0, 1, async () => response({ errors: [{ message: 'bad query' }] })), /bad query/)
})

test('an explorer from before settlement volumes is read from its per-service settlements', async () => {
  // GraphQL servers answer a query they cannot validate with a 200 or a 400; either way, the older schema is asked.
  for (const status of [200, 400]) {
    const asked: string[] = []
    const settlements = await fetchSettlements('https://explorer.test', '0xBUYER', 1_000, 2_500, async (_input, init) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      asked.push(query.includes('settlementVolumes') ? 'volumes' : 'services')
      if (query.includes('settlementVolumes')) return response({ errors: [{ message: 'Cannot query field "settlementVolumes" on type "Query".' }] }, status)
      assert.match(query, /settlements: settlementServices\(where: \{ buyer: \$buyer, timestamp_gte: \$from, timestamp_lt: \$to, deltaAmountUsdc_gt: "0" \}/)
      assert.match(query, /amountUsdc: deltaAmountUsdc/)
      return response({ data: {
        _meta: { status: { base: { id: 8453, block: { number: 5, timestamp: 3 } } } },
        settlements: { items: [
          { txHash: '0xaa', seller: '0xs1', channelId: '0xc1', amountUsdc: '60', timestamp: 10 },
          { txHash: '0xaa', seller: '0xs1', channelId: '0xc1', amountUsdc: '40', timestamp: 10 }, // the same settlement's other service
        ], pageInfo: { hasNextPage: false, endCursor: null } },
      } })
    })
    assert.deepEqual(asked, ['volumes', 'services'], `HTTP ${status}`)
    assert.deepEqual(settlements.settlements, [{ seller: '0xs1', channelId: '0xc1', txHash: '0xaa', time: 10_000, amountUsdc: 100 }])
  }
  // Any other error is the explorer's answer, not a reason to ask the older schema.
  for (const [status, body, error] of [
    [200, { errors: [{ message: 'timeout reading settlementVolumes' }] }, /timeout/],
    [400, { errors: [{ message: 'Variable "$buyer" got invalid value' }] }, /HTTP 400/],
    // A failed answer is never a list, even with one in it.
    [400, { data: { settlements: { items: [], pageInfo: { hasNextPage: false } } }, errors: [{ message: 'rate limited' }] }, /HTTP 400/],
    [500, { errors: [{ message: 'Cannot query field "settlementVolumes" on type "Query".' }] }, /HTTP 500/],
  ] as const) {
    const asked: string[] = []
    await assert.rejects(fetchSettlements('https://explorer.test', '0xb', 0, 1, async (_input, init) => {
      asked.push(String(init?.body).includes('settlementVolumes') ? 'volumes' : 'services')
      return response(body, status)
    }), error)
    assert.deepEqual(asked, ['volumes'], `HTTP ${status}`)
  }
})

test('a seller paid this month for an earlier month\'s purchases is listed with its settlement and no purchases', () => {
  const seller = '4d'.repeat(20)
  const statement = buildStatement({
    period: '2026-11',
    workspace: { id: 'ws_1', name: 'Default', wallet: null },
    buyer: null,
    lines: [],
    deposits: [],
    peers: new Map(),
    settlements: [{ seller: `0x${seller}`, channelId: null, txHash: `0x${'a1'.repeat(32)}`, time: Date.UTC(2026, 10, 2), amountUsdc: 1_250_000 }],
    channelPeers: new Map(),
    settlementsSource: 'https://explorer.test',
    sharedWallet: 0,
    status: 'open',
    now: Date.UTC(2026, 10, 3),
  })
  assert.equal(statement.total, '0.000000')
  assert.equal(statement.suppliers.length, 1)
  assert.equal(statement.suppliers[0]!.peerId, `0x${seller}`)
  assert.deepEqual(statement.suppliers[0]!.lines, [])
  assert.equal(statement.suppliers[0]!.total, '0.000000')
  assert.deepEqual(statement.suppliers[0]!.settlements, [{ txHash: `0x${'a1'.repeat(32)}`, time: Date.UTC(2026, 10, 2), amount: '1.250000' }])
})

test('a delegated seller is paid at its seller contract: its settlements are listed under the peer the buyer paid on that channel', () => {
  const operator = '9e'.repeat(20)
  const contract = '1f'.repeat(20)
  const known = `0x${'c1'.repeat(32)}`
  const statement = buildStatement({
    period: '2026-10',
    workspace: { id: 'ws_1', name: 'Default', wallet: null },
    buyer: null,
    lines: [{ sellerPeerId: operator, model: 'open-model', routingFee: false, requests: 3, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, spentUsdc: 2_000_000 }],
    deposits: [],
    peers: new Map([[operator, { name: 'Proxy Seller', verificationLinks: [] }]]),
    settlements: [
      { seller: `0x${contract}`, channelId: known, txHash: `0x${'b1'.repeat(32)}`, time: Date.UTC(2026, 9, 20), amountUsdc: 1_500_000 },
      // A channel the buyer has no record of: it stays with the address paid.
      { seller: `0x${contract}`, channelId: `0x${'c2'.repeat(32)}`, txHash: `0x${'b2'.repeat(32)}`, time: Date.UTC(2026, 9, 21), amountUsdc: 500_000 },
    ],
    channelPeers: new Map([[known, operator]]),
    settlementsSource: 'https://explorer.test',
    sharedWallet: 0,
    status: 'open',
    now: Date.UTC(2026, 10, 1),
  })
  assert.deepEqual(statement.suppliers.map((supplier) => [supplier.peerId, supplier.name, supplier.total, supplier.settlements?.map((settlement) => settlement.amount)]), [
    [`0x${operator}`, 'Proxy Seller', '2.000000', ['1.500000']],
    [`0x${contract}`, null, '0.000000', ['0.500000']],
  ])
})
