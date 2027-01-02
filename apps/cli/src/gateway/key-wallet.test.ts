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

test('a channel the buyer retired counts only while the chain holds its reserve', async () => {
  const held = { status: 1, deposit: 1_000_000n, settled: 100_000n, closeRequestedAt: 0n }
  const ids = ['held', 'closed', 'never-opened', 'settled-in-full', 'unread']
  const channels = [channel({ seller: '0xseller' }), ...ids.map((channelId) => channel({ channelId, status: 'ghost', seller: '0xseller' }))]
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://x')
    const body = pathname === '/_antseed/balances'
      ? { address: '0x00000000000000000000000000000000000000aa', available: '5.000000', reserved: '2.000000', walletUsdc: '0.000000' }
      : { channels: searchParams.get('all') === '1' ? channels : channels.slice(0, 1) }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const sellersAsked: number[] = []
  const balance = (retiredUp: boolean) => createKeyWalletReader({
    buyerPort: (server.address() as AddressInfo).port,
    secret: 's',
    configPath: '/nonexistent',
    fetchRetailPrices: async () => null,
    resolveChain: async () => ({}) as never,
    readStates: async (_chain, asked, sellers) => {
      if (asked.includes('c1')) return new Map([['c1', held]])
      sellersAsked.push(sellers.size)
      if (!retiredUp) throw new Error('rpc down')
      return new Map([['held', held], ['closed', { ...held, status: 2 }], ['never-opened', { ...held, status: 0 }], ['settled-in-full', { ...held, deposit: 400_000n, settled: 400_000n }]])
    },
  }).balance('team-a')
  try {
    const read = await balance(true)
    // 400000 each on the open channel and on the retired one still held.
    assert.deepEqual([read?.pending, read?.stale], ['0.800000', false])
    assert.deepEqual(sellersAsked, [0], 'not looked up on a contract only the seller names')
    const unread = await balance(false)
    assert.deepEqual([unread?.pending, unread?.stale], ['0.400000', true])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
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
