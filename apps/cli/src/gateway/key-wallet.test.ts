import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AntsChainConfig } from '@antseed/ants'
import type { ChannelChainState } from './console-api/handlers/wallet-mapping.js'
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

test('what a retired channel holds signed counts while the chain has it open, and is not guessed', async (context) => {
  const contract = '0x00000000000000000000000000000000000000c1'
  const open = { status: 1, deposit: 1_000_000n, settled: 100_000n, closeRequestedAt: 0n, contract }
  const rows = [
    channel({ channelId: 'active' }),
    channel({ channelId: 'open', status: 'ghost', cumulativeSigned: '300000' }),
    channel({ channelId: 'ended', status: 'ghost' }),
    channel({ channelId: 'elsewhere', status: 'ghost' }),
    channel({ channelId: 'used-up', status: 'settled', cumulativeSigned: '1200000' }),
    channel({ channelId: 'never-landed', status: 'ghost' }),
    channel({ channelId: 'closing', cumulativeSigned: '1500000' }),
  ]
  const states = new Map<string, ChannelChainState>([
    ['active', open],
    ['open', open],
    ['ended', { ...open, status: 2 }],
    ['elsewhere', { ...open, contract: null }],
    ['used-up', { ...open, settled: 1_000_000n }],
    ['never-landed', { ...open, status: 0 }],
    ['closing', { ...open, closeRequestedAt: 1_000n }],
  ])
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://x')
    const listed = searchParams.get('all') === '1' ? rows : rows.filter(({ status }) => status === 'active')
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(pathname === '/_antseed/channels' ? { channels: listed } : { available: '5.000000', reserved: '1.000000' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => { server.close(); server.closeAllConnections() })
  let now = 1_700_000_000_000
  const reader = createKeyWalletReader({
    buyerPort: (server.address() as AddressInfo).port, secret: 's', configPath: '/nonexistent', fetchRetailPrices: async () => null, now: () => now,
    resolveChain: async () => ({}) as AntsChainConfig,
    readStates: async (_chain, ids) => new Map([...states].filter(([id]) => ids.includes(id))),
  })
  const read = async () => {
    now += 30_001
    const balance = await reader.balance('team-a')
    return [balance?.pending, balance?.stale]
  }
  // 0.4 active, 0.2 open, and of the closing one no more than its reserve: 0.9.
  assert.deepEqual(await read(), ['1.500000', false])
  // Not read this time: as it was last. Never read: not counted, and said.
  states.delete('open')
  assert.deepEqual(await read(), ['1.500000', false])
  rows.push(channel({ channelId: 'unread', status: 'ghost' }))
  assert.deepEqual(await read(), ['1.500000', true])
})
