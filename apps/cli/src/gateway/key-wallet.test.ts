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

test('the room of a channel is what the buyer has not signed of its deposit, while the chain shows it open', async () => {
  const live = (channelId: string, overrides: Record<string, unknown> = {}) => channel({ channelId, peerId: `peer-of-${channelId}`, live: true, reserveCeiling: '1000000', cumulativeSigned: '100000', ...overrides })
  const rows = [
    live('open'),
    live('smaller', { reserveCeiling: '5000000' }),
    live('topped-up'),
    live('unconfirmed', { reserveCeiling: null }),
    live('replaced', { live: false }),
    live('closing'),
    live('closed'),
    live('unread'),
  ]
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ channels: rows }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  let time = 0
  let readStates = async () => new Map(Object.entries({
    open: { status: 1, deposit: 1_000_000n },
    smaller: { status: 1, deposit: 1_000_000n },
    'topped-up': { status: 1, deposit: 2_000_000n },
    unconfirmed: { status: 1, deposit: 1_000_000n },
    replaced: { status: 1, deposit: 1_000_000n },
    closing: { status: 1, deposit: 1_000_000n, closeRequestedAt: 1n },
    closed: { status: 2, deposit: 0n },
  }).map(([id, state]) => [id, { settled: 0n, closeRequestedAt: 0n, ...state }]))
  const reader = createKeyWalletReader({
    buyerPort: (server.address() as AddressInfo).port,
    secret: 's',
    configPath: '/nonexistent',
    fetchRetailPrices: async () => null,
    resolveChain: async () => ({}) as never,
    readStates: () => readStates(),
    now: () => time,
  })
  const room = async () => [...await reader.channelRoom('team-a')].filter(([, usdc]) => usdc > 0)
  try {
    assert.deepEqual(await room(), [['peer-of-open', 900_000], ['peer-of-smaller', 900_000], ['peer-of-topped-up', 900_000]])
    // A channel may have closed since the last read, so nothing is known without a new one.
    readStates = async () => { throw new Error('the chain is busy') }
    time = 5_000
    assert.deepEqual(await room(), [])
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
