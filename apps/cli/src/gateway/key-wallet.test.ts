import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GatewayAlerts } from './alerts/engine.js'
import { createKeyWalletReader, pendingSpend, type KeyWalletReaderOptions } from './key-wallet.js'
import { GatewayStore } from './store.js'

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

const BALANCES = { address: `0x${'aa'.repeat(20)}`, available: '5.000000', reserved: '1.000000', walletUsdc: '0.000000' }
const OPEN = { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n }
type ReadStates = NonNullable<KeyWalletReaderOptions['readStates']>

/** A buyer that lists `rows()` as in use without `all=1` when active, and all of them with it; null fails the request. */
async function withBuyer(rows: () => Array<Record<string, unknown>> | null, readStates: ReadStates, run: (reader: ReturnType<typeof createKeyWalletReader>, clock: { now: number }) => Promise<void>): Promise<void> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const list = rows()
    const body = url.pathname === '/_antseed/balances' ? BALANCES
      : list && { channels: url.searchParams.get('all') === '1' ? list : list.filter((row) => row['status'] === 'active') }
    res.writeHead(body ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const clock = { now: 1_700_000_000_000 }
  try {
    await run(createKeyWalletReader({
      buyerPort: (server.address() as AddressInfo).port, secret: 's', configPath: '/nonexistent', now: () => clock.now,
      fetchRetailPrices: async () => null, resolveChain: async () => ({}) as never, readStates,
    }), clock)
  } finally {
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
  }
}

test('a retired channel counts while the chain holds it open, up to its deposit (#1463)', () => {
  const body = { channels: [
    channel({ status: 'ghost', cumulativeSigned: '1500000' }),
    channel({ channelId: 'c2', status: 'ghost' }),
    channel({ channelId: 'c3', status: 'ghost' }),
  ] }
  const states = new Map([['c1', { ...OPEN, settled: 250_000n }], ['c2', { ...OPEN, status: 2 }]])
  // c1: the deposit less what was settled; c2: settled on chain; c3: not read, so not guessed.
  assert.equal(pendingSpend(body, states), 750_000n)
})

const pendingOf = (balance: Awaited<ReturnType<ReturnType<typeof createKeyWalletReader>['balance']>>) => [balance?.pending, balance?.stale]

test('the balance counts what a retired channel has signed and not settled, and keeps it while the chain cannot be read', async () => {
  let up = true
  const rows = [channel({ cumulativeSigned: '400000' }), channel({ channelId: 'c2', status: 'ghost', cumulativeSigned: '1000000' }),
    channel({ channelId: 'on-its-sellers-contract', status: 'ghost', cumulativeSigned: '50000' })]
  await withBuyer(() => rows, async (_chain, ids) => {
    if (!up) throw new Error('rpc down')
    return new Map(ids.map((id) => [id, { ...OPEN, settled: id === 'c2' ? 250_000n : 0n, elsewhere: id === 'on-its-sellers-contract' }]))
  }, async (reader, clock) => {
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['1.200000', false])
    up = false
    clock.now += 31_000
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['1.200000', true])
  })
})

test('a channel keeps its newest signed amount when the buyer retires it', async () => {
  const row = channel({ cumulativeSigned: '100000' })
  await withBuyer(() => [row], async (_chain, ids) => new Map(ids.map((id) => [id, OPEN])), async (reader, clock) => {
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.100000', false])
    clock.now += 5_000
    row.cumulativeSigned = '900000'
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.900000', false])
    clock.now += 5_000
    row.status = 'ghost'
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.900000', false])
  })
})

test('a channel retired before the chain answered for it still counts, unconfirmed, until it does', async () => {
  const row = channel({ cumulativeSigned: '900000' })
  let answers = false
  // Another channel's read works all along.
  const other = channel({ channelId: 'c2', cumulativeSigned: '300000' })
  await withBuyer(() => [row, other], async (_chain, ids) => new Map(ids.filter((id) => id === 'c2' || answers).map((id) => [id, { ...OPEN, settled: 200_000n }])), async (reader, clock) => {
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['1.000000', true])
    row.status = 'ghost'
    clock.now += 31_000
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['1.000000', true])
    answers = true
    clock.now += 31_000
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.800000', false])
  })
})

test('a channel the buyer sees close is not charged twice, whether or not the chain answers just then', async () => {
  for (const up of [true, false]) {
    const row = channel({ cumulativeSigned: '900000' })
    let state: typeof OPEN | null = OPEN
    await withBuyer(() => [row], async (_chain, ids) => new Map(state ? ids.map((id) => [id, state!]) : []), async (reader, clock) => {
      assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.900000', false])
      // Closed outside the console, a few seconds later: the deposits already lack what was settled.
      clock.now += 5_000
      Object.assign(row, { status: 'settled', settledAmount: '900000' })
      state = up ? { ...OPEN, status: 2, settled: 900_000n } : null
      assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.000000', !up])
    })
  }
})

test('signed spend counts while the chain cannot say whether a reserve landed, past its deadline too', async () => {
  let state: typeof OPEN | null = { ...OPEN, status: 0, deposit: 0n }
  await withBuyer(() => [channel({ cumulativeSigned: '900000', deadline: 1_700_000_015 })], async (_chain, ids) => new Map(state ? ids.map((id) => [id, state!]) : []), async (reader, clock) => {
    await reader.balance('team-a')
    state = null
    clock.now += 50_000
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.900000', true])
    state = OPEN
    clock.now += 35_000
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.900000', false])
  })
})

test('a failed channel list keeps the last pending spend, marked stale, instead of zero', async () => {
  let channelsUp = true
  await withBuyer(() => (channelsUp ? [channel({ cumulativeSigned: '400000' })] : null), async (_chain, ids) => new Map(ids.map((id) => [id, OPEN])), async (reader) => {
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.400000', false])
    channelsUp = false
    assert.deepEqual(pendingOf(await reader.balance('team-a')), ['0.400000', true], 'the last known pending, not zero')
    assert.equal(await reader.balance('team-b'), null, 'never read for this wallet: unknown')
  })
})

test('a low balance alerts whether or not the channels were ever read', async (context) => {
  for (const warm of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'antseed-key-wallet-'))
    const store = new GatewayStore(dir)
    context.after(() => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const { id: workspaceId, buyerIdentity } = store.defaultWorkspace()
    store.createAlertDestination({ workspaceId, kind: 'webhook', label: 'Ops', target: 'https://hooks.example.test/x', secret: 'whsec_test', events: ['balance'], enabled: true })
    store.setAlertSettings(workspaceId, { lowBalanceUsdc: 10_000_000, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
    const sent: string[] = []
    let channelsUp = warm
    let chainReads = 0
    await withBuyer(() => (channelsUp ? [channel({})] : null), async () => { chainReads++; throw new Error('rpc down') }, async (reader) => {
      if (warm) await reader.balance(buyerIdentity)
      channelsUp = false
      const before = chainReads
      const alerts = new GatewayAlerts({
        store,
        transport: { send: async (_destination, event) => { sent.push(event.type) }, emailConfigured: () => false },
        balance: (name) => reader.deposits(name),
        walletAddress: async () => null,
        spendFeedState: () => 'reporting',
        emptyRecoveryUsdc: 500_000,
      })
      await alerts.tick()
      await alerts.stop()
      assert.equal(chainReads, before)
    })
    assert.deepEqual(sent, ['balance.low'], warm ? 'warm' : 'cold')
  }
})
