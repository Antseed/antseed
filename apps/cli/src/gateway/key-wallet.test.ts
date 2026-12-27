import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createKeyWalletReader, pendingSpend } from './key-wallet.js'

const channel = (overrides: Record<string, unknown>) => ({ channelId: 'c1', status: 'active', cumulativeSigned: '500000', settledAmount: null, ...overrides })

test('pending spend is what open channels hold signed but unsettled, the chain settlement winning', () => {
  const body = { channels: [channel({}), channel({ channelId: 'c2', cumulativeSigned: '300000' }), channel({ channelId: 'c3', status: 'settled' })] }
  const states = new Map([['c2', { status: 1, deposit: 1_000_000n, settled: 200_000n, closeRequestedAt: 0n }]])
  // c1: nothing read from the chain, so all of it counts; c2: 300000 - 200000; c3: not open.
  assert.equal(pendingSpend(body, states), 600_000n)
})

test('a channel the chain has closed holds nothing pending', () => {
  const states = new Map([['c1', { status: 2, deposit: 0n, settled: 500_000n, closeRequestedAt: 0n }]])
  assert.equal(pendingSpend({ channels: [channel({})] }, states), 0n)
  assert.equal(pendingSpend({}, new Map()), 0n)
})

test('a failed channel read keeps the last pending spend, marked stale, instead of zero', async () => {
  let channelsUp = true
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    if (path === '/_antseed/balances') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ address: '0x00000000000000000000000000000000000000aa', available: '5.000000', reserved: '1.000000', walletUsdc: '0.000000' }))
    } else if (path === '/_antseed/channels' && channelsUp) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ channels: [channel({ cumulativeSigned: '400000' })] }))
    } else {
      res.writeHead(503).end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const reader = createKeyWalletReader({
    buyerPort: (server.address() as AddressInfo).port,
    secret: 's',
    configPath: '/nonexistent',
    fetchRetailPrices: async () => null,
    readStates: async () => new Map(),
  })
  try {
    const first = await reader.balance('team-a')
    assert.equal(first?.pending, '0.400000')
    assert.equal(first?.stale, false)
    channelsUp = false
    const second = await reader.balance('team-a')
    assert.equal(second?.pending, '0.400000', 'the last known pending, not zero')
    assert.equal(second?.stale, true)
    assert.equal(await reader.balance('team-b'), null, 'never read for this wallet: unknown')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('a balance is confirmed by two new reads', async () => {
  // [available, wallet, stale] per fresh read, in order.
  type Read = [string, string | null, boolean?]
  let reads: Read[] = []
  let delayMs = 0
  let address: string | null = '0x00000000000000000000000000000000000000aa'
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    let body: unknown = { channels: [] }
    if (url.pathname === '/_antseed/balances') {
      assert.equal(url.searchParams.get('fresh'), '1')
      assert.equal(url.searchParams.get('identity'), 'team', 'the wallet of the workspace asked about')
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      const [available, walletUsdc, stale] = reads.shift()!
      body = { address, available, reserved: '0.000000', walletUsdc, stale }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const reader = createKeyWalletReader({
    buyerPort: (server.address() as AddressInfo).port, secret: 's', configPath: '/nonexistent',
    fetchRetailPrices: async () => null, readStates: async () => new Map(), confirmDelayMs: 1,
  })
  const confirm = async (first: Read, second: Read) => {
    reads = [first, second]
    const balance = await reader.confirmedBalance('team')
    return balance && [balance.available, balance.wallet]
  }
  try {
    assert.deepEqual(await confirm(['1.000000', '2.000000'], ['1.000000', '2.000000']), ['1.000000', '2.000000'])
    assert.equal(await confirm(['0.000000', '0.000000'], ['100.000000', '0.000000']), null, 'the first read missed a sweep')
    assert.equal(await confirm(['1.000000', '0.000000'], ['1.000000', '100.000000']), null, 'USDC just arrived')
    assert.equal(await confirm(['0.000000', '100.000000'], ['100.000000', '100.000000']), null, 'the second read counts a sweep twice')
    assert.deepEqual(await confirm(['90.000000', '0.000000'], ['85.000000', '0.000000']), ['85.000000', '0.000000'], 'credits are spent')
    assert.deepEqual(await confirm(['1.000000', null], ['1.000000', null]), ['1.000000', null], 'the credits alone')
    assert.equal(await confirm(['1.000000', '0.000000', true], ['1.000000', '0.000000']), null, 'the first read is an older one')

    address = null
    assert.equal(await confirm(['1.000000', '2.000000'], ['1.000000', '2.000000']), null, 'whose wallet is unknown')
    address = '0x00000000000000000000000000000000000000aa'

    const stop = new AbortController()
    reads = [['1.000000', '2.000000']]
    const stopped = reader.confirmedBalance('team', stop.signal)
    stop.abort()
    await assert.rejects(stopped)

    delayMs = 3_200
    assert.deepEqual(await confirm(['1.000000', '2.000000'], ['1.000000', '2.000000']), ['1.000000', '2.000000'], 'a slow chain is waited for')
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
