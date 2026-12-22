import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GatewayAlerts } from './alerts/engine.js'
import { createKeyWalletReader } from './key-wallet.js'
import { GatewayStore } from './store.js'

const NOW = 1_800_000_000
const channel = (overrides: Record<string, unknown>) => ({ channelId: 'c1', status: 'active', cumulativeSigned: '500000', settledAmount: null, ...overrides })
const BALANCES = { address: '0x00000000000000000000000000000000000000aa', available: '5.000000', reserved: '1.000000', walletUsdc: '0.000000' }

/** A buyer daemon as the gateway sees it, recording each path it is asked for. */
async function withBuyer(
  answer: (path: string) => unknown | null,
  run: (reader: ReturnType<typeof createKeyWalletReader>, paths: string[]) => Promise<void>,
): Promise<void> {
  const paths: string[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    paths.push(url.pathname)
    const body = answer(url.pathname)
    if (body === null) {
      res.writeHead(503).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const reader = createKeyWalletReader({
    buyerPort: (server.address() as AddressInfo).port,
    secret: 's',
    configPath: '/nonexistent',
    fetchRetailPrices: async () => null,
    now: () => NOW * 1000,
  })
  try {
    await run(reader, paths)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('the key balance reports the pending spend the buyer works out from its stored chain records, and reads no channel history (#1463)', async () => {
  const history = { channels: Array.from({ length: 500 }, (_, index) => channel({ channelId: `c${index}`, status: 'ghost', cumulativeSigned: '1000000' })) }
  await withBuyer(
    (path) => (path === '/_antseed/balances'
      ? { ...BALANCES, channels: { pending: '0.400000', held: '1.000000', unaccountedReserved: '0.000000', stale: false } }
      : history),
    async (reader, paths) => {
      const balance = await reader.balance('team-a')
      assert.equal(balance?.pending, '0.400000')
      assert.equal(balance?.stale, false)
      assert.deepEqual(paths, ['/_antseed/balances'])
    },
  )
})

test('channel figures no current chain read confirms mark the pending spend stale, not the balance', async () => {
  let balanceStale = false
  await withBuyer(
    () => ({ ...BALANCES, ...(balanceStale ? { stale: true } : {}), channels: { pending: '0.100000', held: '0.000000', unaccountedReserved: null, stale: true } }),
    async (reader) => {
      const balance = await reader.balance('team-a')
      assert.deepEqual([balance?.pending, balance?.stale, balance?.pendingStale], ['0.100000', false, true])
      balanceStale = true
      assert.equal((await reader.balance('team-a'))?.stale, true, 'the buyer could not read the balance itself')
    },
  )
})

test('a low balance alerts while the buyer is still reading its channels from the chain', async (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-key-wallet-'))
  const store = new GatewayStore(dir)
  context.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { id: workspaceId } = store.defaultWorkspace()
  store.createAlertDestination({ workspaceId, kind: 'webhook', label: 'Ops', target: 'https://hooks.example.test/x', secret: 'whsec_test', events: ['balance'], enabled: true })
  store.setAlertSettings(workspaceId, { lowBalanceUsdc: 10_000_000, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  const sent: string[] = []
  await withBuyer(
    () => ({ ...BALANCES, channels: { pending: '0.100000', held: '1.000000', unaccountedReserved: null, stale: true } }),
    async (reader) => {
      const alerts = new GatewayAlerts({
        store,
        transport: { send: async (_destination, event) => { sent.push(event.type) }, emailConfigured: () => false },
        balance: (name) => reader.balance(name),
        walletAddress: async () => null,
        spendFeedState: () => 'reporting',
        emptyRecoveryUsdc: 500_000,
      })
      await alerts.tick()
      await alerts.stop()
    },
  )
  assert.deepEqual(sent, ['balance.low'])
})

test('for a buyer that predates reporting pending spend, the rows its store calls open count', async () => {
  let channelsUp = true
  await withBuyer(
    (path) => (path === '/_antseed/balances' ? BALANCES : channelsUp ? { channels: [
      channel({ cumulativeSigned: '400000' }),
      channel({ channelId: 'c2', cumulativeSigned: '300000', settledAmount: '300000' }),
      channel({ channelId: 'c3', status: 'ghost' }),
    ] } : null),
    async (reader, paths) => {
      const first = await reader.balance('team-a')
      assert.deepEqual([first?.pending, first?.pendingStale], ['0.400000', false])
      assert.deepEqual(paths, ['/_antseed/balances', '/_antseed/channels'])
      // Its channel list fails: the last known pending, not zero, marked stale (the balance itself was read).
      channelsUp = false
      const second = await reader.balance('team-a')
      assert.deepEqual([second?.pending, second?.pendingStale], ['0.400000', true])
      assert.equal(await reader.balance('team-b'), null, 'never read for this wallet: unknown')
    },
  )
})
