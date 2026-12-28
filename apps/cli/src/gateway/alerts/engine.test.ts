import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import type { SpendFeedState } from '../spend-feed.js'
import { GatewayStore, type AlertDestinationRecord, type AlertEventGroup, type ApiKeyRecord } from '../store.js'
import type { AlertTransport } from './channels.js'
import { decimalToUsdc } from '../money.js'
import { GatewayAlerts, type AlertWalletBalance } from './engine.js'
import type { AlertEvent } from './events.js'

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.UTC(2026, 10, 10, 12)
const USD = 1_000_000

let dir: string
let store: GatewayStore
let now: number
let sent: Array<{ destination: AlertDestinationRecord; event: AlertEvent }>
let failures: number
let balance: AlertWalletBalance | null
let feed: SpendFeedState
let alerts: GatewayAlerts
let ledgerSeq: number

const workspaceId = () => store.defaultWorkspace().id

function makeAlerts(overrides: Partial<ConstructorParameters<typeof GatewayAlerts>[0]> = {}): GatewayAlerts {
  const transport: AlertTransport = {
    async send(destination, event) {
      if (failures > 0) {
        failures -= 1
        throw new Error('receiver down')
      }
      sent.push({ destination, event })
    },
    emailConfigured: () => false,
  }
  return new GatewayAlerts({
    store,
    transport,
    balance: async () => balance,
    walletAddress: async () => `0x${'11'.repeat(20)}`,
    spendFeedState: () => feed,
    consoleUrl: () => 'https://gateway.example.test',
    emptyRecoveryUsdc: 2 * USD,
    now: () => now,
    balanceIntervalMs: 0,
    spendTrackingGraceMs: 60_000,
    retryDelaysMs: [],
    ...overrides,
  })
}

function destination(events: AlertEventGroup[] = ['balance', 'limits', 'gateway']): AlertDestinationRecord {
  return store.createAlertDestination({ workspaceId: workspaceId(), kind: 'webhook', label: 'Ops', target: 'https://hooks.example.test/x', secret: 'whsec_test', events, enabled: true })
}

function spend(keyId: string, amountUsdc: number): void {
  ledgerSeq += 1
  store.recordLedgerEntry({ kind: 'spend', keyId, buyerIdentity: store.defaultWorkspace().buyerIdentity, amountUsdc, externalRef: `test:${ledgerSeq}`, createdAt: now })
}

/** Lets fire-and-forget deliveries finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const types = () => sent.map((entry) => entry.event.type)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'antseed-alerts-'))
  now = T0
  store = new GatewayStore(dir, () => now)
  sent = []
  failures = 0
  balance = { available: '50.000000', wallet: '0.000000', stale: false }
  feed = 'reporting'
  ledgerSeq = 0
  alerts = makeAlerts()
})

afterEach(async () => {
  await alerts.stop()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

test('decimalToUsdc parses the buyer decimal strings, negative included', () => {
  assert.equal(decimalToUsdc('12.5'), 12_500_000)
  assert.equal(decimalToUsdc('-0.100000'), -100_000)
  assert.equal(decimalToUsdc('abc'), null)
  assert.equal(decimalToUsdc('1.1234567'), null)
  assert.equal(decimalToUsdc(null), null)
})

test('low credits alert once, recover once, then alert again on the next drop', async () => {
  destination()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: 50 * USD, limitWarnPercent: null, repeatMinutes: null })
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [], 'above the threshold: nothing')

  balance = { available: '3.200000', wallet: '1.000000', stale: false }
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low'], 'one alert while it stays low')
  const low = sent[0]!.event
  assert.equal(low.data['available_usd'], '3.200000')
  assert.equal(low.data['funds_usd'], '4.200000', 'credits plus the wallet')
  assert.equal(low.data['suggested_topup_usd'], '45.800000', 'up to the top-up target, counting the wallet')
  assert.equal(low.data['wallet_address'], `0x${'11'.repeat(20)}`)
  assert.equal(low.data['console_url'], 'https://gateway.example.test/console/wallet')

  balance = { available: '60.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low', 'balance.ok'])

  balance = { available: '9.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low', 'balance.ok', 'balance.low'])
})

test('low credits count the USDC still waiting in the wallet', async () => {
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 100 * USD, topupTargetUsdc: 5000 * USD, limitWarnPercent: null, repeatMinutes: 60 })
  // Credits are capped at the credit limit, so most of a large top-up waits in the wallet to be swept in.
  balance = { available: '60.000000', wallet: '4400.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [], 'credits under the threshold, funds far above it: nothing')

  balance = { available: '60.000000', wallet: '20.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low'])
  const low = sent[0]!.event
  assert.equal(low.data['funds_usd'], '80.000000')
  assert.equal(low.data['suggested_topup_usd'], '4920.000000')
  assert.match(low.message, /in credits, .* in the wallet\)/)

  balance = { available: '500.000000', wallet: '4000.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low', 'balance.ok'])
})

test('out of credits stays open while only the wallet holds funds, and closes once credits can pay', async () => {
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 100 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  const { key } = store.createKey({ label: 'App', limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  balance = { available: '0.010000', wallet: '500.000000', stale: false }
  alerts.outOfCredits(key)
  await settle()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty'], 'requests still fail until the wallet is swept in')

  balance = { available: '480.000000', wallet: '20.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
})

test('a stale or unread balance changes nothing', async () => {
  destination()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = { available: '1.000000', wallet: null, stale: true }
  await alerts.tick()
  balance = null
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])
})

test('nothing opens without a destination for it, so a destination added later still hears of it', async () => {
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = { available: '1.000000', wallet: '0.000000', stale: false }
  destination(['limits'])
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])
  assert.equal(store.getAlertIncident(workspaceId(), 'balance.low'), null)

  destination(['balance'])
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low'])
})

test('an open alert repeats every repeatMinutes', async () => {
  destination()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: 30 })
  balance = { available: '1.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  now += 29 * 60_000
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low'])
  now += 2 * 60_000
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low', 'balance.low'])
})

test('spend limits warn near, alert when reached, and start over in the next period', async () => {
  destination()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: null, topupTargetUsdc: null, limitWarnPercent: 80, repeatMinutes: null })
  const { key } = store.createKey({ label: 'CI', limits: { daily: 10 * USD, monthly: null, total: null }, expiresAt: null })
  spend(key.id, 7 * USD)
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])

  spend(key.id, 1 * USD)
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['limit.near'])
  assert.equal(sent[0]!.event.data['scope_label'], 'CI')
  assert.equal(sent[0]!.event.data['period'], 'daily')

  spend(key.id, 2 * USD)
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['limit.near', 'limit.reached'])

  now += DAY
  await alerts.tick()
  await settle()
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [], 'a past period closes quietly')
  spend(key.id, 9 * USD)
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['limit.near', 'limit.reached', 'limit.near'])
})

test('a cap refusing a request alerts at once, and the poll does not repeat it', async () => {
  destination(['limits'])
  const { key } = store.createKey({ label: 'CI', limits: { daily: 5 * USD, monthly: null, total: null }, expiresAt: null })
  spend(key.id, 5 * USD)
  alerts.limitRefused(key, { period: 'daily', limitUsdc: 5 * USD, spentUsdc: 5 * USD, heldUsdc: 0, resetsAt: T0 + DAY, level: 'key' })
  await settle()
  assert.deepEqual(types(), ['limit.reached'])
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['limit.reached'])
})

test('a cap full of requests in flight is not reported as reached', async () => {
  destination(['limits'])
  const { key } = store.createKey({ label: 'CI', limits: { daily: 5 * USD, monthly: null, total: null }, expiresAt: null })
  alerts.limitRefused(key, { period: 'daily', limitUsdc: 5 * USD, spentUsdc: 1 * USD, heldUsdc: 4 * USD, resetsAt: T0 + DAY, level: 'key' })
  await settle()
  assert.deepEqual(types(), [])
})

test('out of credits alerts once and closes with one recovery when credits are back', async () => {
  destination(['balance'])
  const { key } = store.createKey({ label: 'App', limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  balance = { available: '0.010000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  alerts.outOfCredits(key)
  await settle()
  assert.deepEqual(types(), ['balance.empty'])
  assert.equal(sent[0]!.event.severity, 'critical')

  balance = { available: '1.000000', wallet: null, stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty'], 'under one request\'s hold: still out')

  balance = { available: '25.000000', wallet: null, stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
})

test('out of credits repeats every repeatMinutes while it stays open, without another refused request', async () => {
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: null, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: 30 })
  const { key } = store.createKey({ label: 'App', limits: { daily: null, monthly: null, total: null }, expiresAt: null })
  balance = { available: '0.010000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  now += 10 * 60_000
  alerts.outOfCredits(key)
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty'])

  now += 25 * 60_000
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.empty'], 'the poll sends the reminder')

  now += 31 * 60_000
  alerts.outOfCredits(key)
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.empty', 'balance.empty'], 'so does a refused request')
})

test('spend tracking alerts after the grace period, while keys are capped, and recovers', async () => {
  destination(['gateway'])
  alerts = makeAlerts({ anyBudgets: () => true })
  feed = 'unreachable'
  await alerts.tick()
  now += 30_000
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [], 'within the grace period')
  now += 60_000
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['spend_tracking.down'])
  feed = 'reporting'
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['spend_tracking.down', 'spend_tracking.ok'])
})

test('a failed delivery is retried and every attempt is logged', async () => {
  alerts = makeAlerts({ retryDelaysMs: [1] })
  const dest = destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = { available: '1.000000', wallet: '0.000000', stale: false }
  failures = 1
  await alerts.tick()
  await settle()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await settle()
  assert.deepEqual(types(), ['balance.low'])
  const log = store.listAlertDeliveries(workspaceId())
  assert.deepEqual(log.map((entry) => entry.ok), [true, false], 'newest first')
  assert.equal(log[1]!.error, 'receiver down')
  assert.equal(log[0]!.eventId, log[1]!.eventId, 'a resend keeps the event id')
  const after = store.getAlertDestination(dest.id)!
  assert.equal(after.lastError, null)
  assert.ok(after.lastSentAt)
})

test('a resend still waiting when its incident closes or opens again is dropped', async () => {
  alerts = makeAlerts({ retryDelaysMs: [30] })
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: 50 * USD, limitWarnPercent: null, repeatMinutes: null })
  const waitForResends = async () => {
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await settle()
  }

  // Low credits fails to go out; the workspace is topped up before its resend is due.
  balance = { available: '1.000000', wallet: '0.000000', stale: false }
  failures = 1
  await alerts.tick()
  await settle()
  balance = { available: '60.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  await waitForResends()
  assert.deepEqual(types(), ['balance.ok'], 'no low-credit alert, and no top-up asked for, after the recovery')

  // Low again; its recovery fails to go out, and credits drop again before the recovery's resend is due.
  balance = { available: '1.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  await settle()
  failures = 1
  balance = { available: '60.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  await settle()
  balance = { available: '2.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  await waitForResends()
  assert.deepEqual(types(), ['balance.ok', 'balance.low', 'balance.low'], 'no recovery after credits dropped again')
})

test('a recovery superseded by the next alert stays dropped after the incident closes again', async () => {
  alerts = makeAlerts({ retryDelaysMs: [30] })
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  const low = { available: '1.000000', wallet: '0.000000', stale: false }
  const topped = { available: '60.000000', wallet: '0.000000', stale: false }
  balance = low
  await alerts.tick()
  await settle()
  // The recovery fails to go out; credits drop and come back again before its resend is due.
  failures = 1
  balance = topped
  await alerts.tick()
  await settle()
  for (const next of [low, topped]) {
    balance = next
    await alerts.tick()
    await settle()
  }
  await new Promise((resolve) => setTimeout(resolve, 60))
  await settle()
  assert.deepEqual(types(), ['balance.low', 'balance.low', 'balance.ok'], 'only the newest recovery')
})

test('a recovery is still resent after polls that find its condition over', async () => {
  alerts = makeAlerts({ retryDelaysMs: [40] })
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = { available: '1.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  await settle()
  failures = 1
  balance = { available: '60.000000', wallet: '0.000000', stale: false }
  await alerts.tick()
  await settle()
  // Healthy polls before the resend is due.
  await alerts.tick()
  await alerts.tick()
  await settle()
  await new Promise((resolve) => setTimeout(resolve, 70))
  await settle()
  assert.deepEqual(types(), ['balance.low', 'balance.ok'])
})

test('a resend is dropped when its destination stops taking that alert', async () => {
  alerts = makeAlerts({ retryDelaysMs: [30] })
  const dest = destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = { available: '1.000000', wallet: '0.000000', stale: false }
  failures = 1
  await alerts.tick()
  await settle()
  store.updateAlertDestination(dest.id, { events: ['limits'] })
  await new Promise((resolve) => setTimeout(resolve, 60))
  await settle()
  assert.deepEqual(types(), [])
  assert.equal(store.listAlertDeliveries(workspaceId()).length, 1, 'only the failed first attempt')
})

test('a disabled destination gets nothing; a test goes to one destination', async () => {
  const off = destination(['balance'])
  store.updateAlertDestination(off.id, { enabled: false })
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = { available: '1.000000', wallet: null, stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])
  const result = await alerts.sendTest(off)
  assert.deepEqual(result, { ok: true, error: null })
  assert.deepEqual(types(), ['test'])
})

// The rows of the list of right answers for unread balances: threshold $100, top-up target $5,000,
// $0.30 per request and repeats off, unless a test says otherwise. "Unread" is a wallet of null,
// or no balance at all (credits unread too).
let rowPerRequest = 0.3
const MIN = 60_000

async function rowSetup(settings: { low?: number | null; target?: number | null; repeat?: number | null; perRequest?: number } = {}): Promise<ApiKeyRecord> {
  rowPerRequest = settings.perRequest ?? 0.3
  await alerts.stop()
  alerts = makeAlerts({ emptyRecoveryUsdc: Math.round(rowPerRequest * USD) })
  destination(['balance'])
  rowSettings(settings)
  return store.createKey({ label: 'App', limits: { daily: null, monthly: null, total: null }, expiresAt: null }).key
}

function rowSettings(settings: { low?: number | null; target?: number | null; repeat?: number | null }): void {
  const usdc = (value: number | null | undefined, fallback: number | null) => value === undefined ? fallback : value === null ? null : Math.round(value * USD)
  store.setAlertSettings(workspaceId(), {
    lowBalanceUsdc: usdc(settings.low, 100 * USD), topupTargetUsdc: usdc(settings.target, 5000 * USD),
    limitWarnPercent: null, repeatMinutes: settings.repeat ?? null,
  })
}

/** Credits and wallet as the buyer reports them; null credits means nothing can be read. */
function reads(available: string | null, wallet: string | null): void {
  balance = available === null ? null : { available, wallet, stale: false }
}

async function check(minutes = 2): Promise<void> {
  now += minutes * MIN
  await alerts.tick()
  await settle()
}

async function refuse(key: ApiKeyRecord): Promise<void> {
  alerts.outOfCredits(key)
  await settle()
}

async function restart(): Promise<void> {
  await alerts.stop()
  store.close()
  store = new GatewayStore(dir, () => now)
  alerts = makeAlerts({ emptyRecoveryUsdc: Math.round(rowPerRequest * USD) })
}

/** Each alert sent, with the amount it asks for ('-' for none). */
const asked = () => sent.map(({ event }) => `${event.type} ${event.data['suggested_topup_usd'] ?? '-'}`)

test('A1: credits under the threshold with the wallet unread send nothing', async () => {
  await rowSetup()
  reads('60.000000', null)
  await check()
  assert.deepEqual(asked(), [])
  assert.equal(store.getAlertIncident(workspaceId(), 'balance.low'), null)
})

test('A2: after A1 the wallet is read with $4,400: nothing', async () => {
  await rowSetup()
  reads('60.000000', null)
  await check()
  reads('60.000000', '4400.000000')
  await check()
  assert.deepEqual(asked(), [])
})

test('A3: after A1 the wallet is read with $20: credits are low, asking $4,920', async () => {
  await rowSetup()
  reads('60.000000', null)
  await check()
  reads('60.000000', '20.000000')
  await check()
  assert.deepEqual(asked(), ['balance.low 4920.000000'])
})

test('A4: after A1 the wallet is read empty: credits are low, asking $4,940', async () => {
  await rowSetup()
  reads('60.000000', null)
  await check()
  reads('60.000000', '0.000000')
  await check()
  assert.deepEqual(asked(), ['balance.low 4940.000000'])
})

test('A5: $150 in credits with the wallet unread and no alert open: nothing', async () => {
  await rowSetup()
  reads('150.000000', null)
  await check()
  await check()
  assert.deepEqual(asked(), [])
})

test('A6: a refused request with the wallet unread alerts at once, without an amount or a total', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  assert.deepEqual(asked(), ['balance.empty -'])
  const event = sent[0]!.event
  assert.equal(event.data['available_usd'], '0.010000')
  assert.equal(event.data['wallet_usd'], null)
  assert.equal(event.data['funds_usd'], null)
  assert.equal(event.data['suggested_topup_usd'], null)
  assert.equal(event.data['wallet_address'], `0x${'11'.repeat(20)}`)
  assert.doesNotMatch(event.message, /Top up/)
  assert.match(event.message, /wallet couldn't be read/)
})

test('A7: a refused request with nothing read alerts at once, without a credits amount either', async () => {
  const key = await rowSetup()
  reads(null, null)
  await refuse(key)
  assert.deepEqual(asked(), ['balance.empty -'])
  const event = sent[0]!.event
  for (const field of ['available_usd', 'wallet_usd', 'funds_usd', 'suggested_topup_usd']) assert.equal(event.data[field], null, field)
  assert.equal(event.data['wallet_address'], `0x${'11'.repeat(20)}`, 'the deposit address is read separately')
  assert.doesNotMatch(event.message, /Top up/)
  assert.match(event.message, /credits and the wallet couldn't be read/)
})

for (const [row, first] of [['A6', '0.010000'], ['A7', null]] as const) {
  test(`A8: after ${row} both are read, $0.01 and an empty wallet: one more out of credits with $4,999.99`, async () => {
    const key = await rowSetup()
    reads(first, null)
    await refuse(key)
    reads('0.010000', '0.000000')
    await check()
    await check()
    assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.990000'])
    assert.notEqual(sent[0]!.event.id, sent[1]!.event.id, 'its own id')
  })
}

test('A9: after A6, $0.01 in credits and $20 in the wallet: one more with $4,979.99', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', '20.000000')
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4979.990000'])
})

test('A10: after A8, more checks, a restart and a wallet unread then read again send nothing more', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', '0.000000')
  await check()
  await check()
  await restart()
  await check()
  reads('0.010000', null)
  await check()
  reads('0.010000', '0.000000')
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.990000'])
})

test('A11: after A6, $10 in credits and $4,390 in the wallet: topped up once, no second out of credits', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  reads('10.000000', '4390.000000')
  await check()
  await check()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
})

test('A12: after A6, $0.01 in credits and $4,400 waiting in the wallet: one more with $599.99', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', '4400.000000')
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 599.990000'])
})

test('A12b: after A6, $5,000 waiting in the wallet: nothing extra, then topped up once credits cover a request', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', '5000.000000')
  await check()
  await check()
  assert.deepEqual(asked(), ['balance.empty -'])
  reads('1.050000', '4998.960000')
  await check()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
})

test('A13: after A6 credits rise to $60 while the wallet is unread, then it is read empty: one more with $4,940', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  reads('60.000000', null)
  await check()
  await check()
  assert.deepEqual(asked(), ['balance.empty -'])
  reads('60.000000', '0.000000')
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4940.000000'])
})

for (const [row, first] of [['A6', '0.010000'], ['A7', null]] as const) {
  test(`A14: a restart after ${row}, then both read: as A8`, async () => {
    const key = await rowSetup()
    reads(first, null)
    await refuse(key)
    await restart()
    reads('0.010000', '0.000000')
    await check()
    await check()
    assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.990000'])
  })
}

test('A15: after A6 the balance stays unread for many checks: nothing more', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  for (let i = 0; i < 20; i += 1) {
    if (i % 3 === 0) reads(null, null)
    else if (i % 3 === 1) reads('0.010000', null)
    else balance = { available: '0.010000', wallet: '0.000000', stale: true }
    await check()
  }
  assert.deepEqual(asked(), ['balance.empty -'])
})

test('A16: credits back at $150 with the wallet unread end an open alert: topped up once, naming the credits, no total', async () => {
  const key = await rowSetup()
  reads('60.000000', '20.000000')
  await check()
  reads('150.000000', null)
  await check()
  await check()
  assert.deepEqual(types(), ['balance.low', 'balance.ok'])
  const ok = sent[1]!.event
  assert.equal(ok.data['available_usd'], '150.000000')
  assert.equal(ok.data['funds_usd'], null)
  assert.equal(ok.data['suggested_topup_usd'], null)
  assert.match(ok.message, /\$150\.00 in credits/)

  sent = []
  reads('0.010000', null)
  await refuse(key)
  reads('150.000000', null)
  await check()
  await check()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'], 'out of credits too')
})

test('A17: no threshold and no target: out of credits at once, and no second alert', async () => {
  const key = await rowSetup({ low: null, target: null })
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', '0.000000')
  await check()
  await check()
  assert.deepEqual(asked(), ['balance.empty -'])
})

test('A18: only a threshold: one more alert with $99.99', async () => {
  const key = await rowSetup({ target: null })
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', '0.000000')
  await check()
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 99.990000'])
})

test('A19: only a target: one more alert with $4,999.99', async () => {
  const key = await rowSetup({ low: null })
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', '0.000000')
  await check()
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.990000'])
})

test('A20: only a target, credits back at $1 with the wallet unread: topped up', async () => {
  const key = await rowSetup({ low: null })
  reads('0.010000', null)
  await refuse(key)
  reads('1.000000', null)
  await check()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
})

test('A21: threshold and target cleared after A6: no second alert until one is set, then the amount', async () => {
  const key = await rowSetup()
  reads('0.010000', null)
  await refuse(key)
  rowSettings({ low: null, target: null })
  reads('0.010000', '0.000000')
  await check()
  await check()
  assert.deepEqual(asked(), ['balance.empty -'])
  rowSettings({ low: null, target: 5000 })
  await check()
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.990000'])
})

test('A21b: threshold $1, $2 per request, $1.50 in credits and an empty wallet: one more with $4,998.50', async () => {
  const key = await rowSetup({ low: 1, perRequest: 2 })
  reads('1.500000', null)
  await refuse(key)
  reads('1.500000', '0.000000')
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4998.500000'])
})

test('A21c: only a target, $0.01 in credits and $0.50 in the wallet: one more with $4,999.49', async () => {
  const key = await rowSetup({ low: null })
  reads(null, null)
  await refuse(key)
  reads('0.010000', '0.500000')
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.490000'])
})

test('A21d: out of credits opened by the gateway before the update: nothing extra', async () => {
  await rowSetup()
  store.openAlertIncident(workspaceId(), 'balance.empty')
  store.touchAlertIncident(workspaceId(), 'balance.empty')
  reads('0.010000', '0.000000')
  await check()
  await check()
  assert.deepEqual(asked(), [])
})

test('A22: repeats on, both read before a repeat is due: the amount goes out then, and the next repeat counts from there', async () => {
  const key = await rowSetup({ repeat: 60 })
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', '0.000000')
  await check(30)
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.990000'])
  await check(32)
  assert.deepEqual(asked().length, 2, '62 minutes after the first alert, 32 after the amount: not due')
  await check(30)
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.990000', 'balance.empty 4999.990000'])
})

test('A23: repeats on, a due repeat with the wallet unread and credits under a request: a reminder without an amount', async () => {
  const key = await rowSetup({ repeat: 60 })
  reads('0.010000', null)
  await refuse(key)
  reads('0.010000', null)
  await check(61)
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty -'])
  reads('0.010000', '0.000000')
  await check()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty -', 'balance.empty 4999.990000'], 'still owed')
})

test('A23: after an alert that had the amount, the next one with an amount is the next normal repeat', async () => {
  const key = await rowSetup({ repeat: 60 })
  reads('0.010000', '0.000000')
  await refuse(key)
  reads('0.010000', null)
  await check(61)
  reads('0.010000', '0.000000')
  await check()
  await check()
  assert.deepEqual(asked(), ['balance.empty 4999.990000', 'balance.empty -'])
  await check(60)
  assert.deepEqual(asked(), ['balance.empty 4999.990000', 'balance.empty -', 'balance.empty 4999.990000'])
})

test('A24: a due repeat with nothing read sends nothing; a refused request then sends a reminder without an amount', async () => {
  const key = await rowSetup({ repeat: 60 })
  reads('0.010000', null)
  await refuse(key)
  reads(null, null)
  await check(61)
  assert.deepEqual(asked(), ['balance.empty -'])
  await refuse(key)
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty -'])
})

for (const [wallet, expected] of [['40.000000', 'balance.ok -'], ['20.000000', 'balance.empty 4920.000000']] as const) {
  test(`A25: a due repeat with credits back at $60 and the wallet unread waits; then, with $${wallet} in the wallet, ${expected}`, async () => {
    const key = await rowSetup({ repeat: 60 })
    reads('0.010000', '0.000000')
    await refuse(key)
    reads('60.000000', null)
    await check(61)
    await check()
    assert.deepEqual(types(), ['balance.empty'])
    reads('60.000000', wallet)
    await check()
    assert.deepEqual(types().length, 2)
    assert.equal(sent[1]!.event.type + ' ' + (expected.startsWith('balance.ok') ? '-' : sent[1]!.event.data['suggested_topup_usd']), expected)
  })
}

for (const [wallet, expected] of [['20.000000', 'balance.low'], ['4400.000000', 'balance.ok']] as const) {
  test(`A26: credits low open, a due repeat with the wallet unread waits; then, with $${wallet} in the wallet, ${expected}`, async () => {
    await rowSetup({ repeat: 60 })
    reads('60.000000', '20.000000')
    await check()
    reads('60.000000', null)
    await check(61)
    await check()
    assert.deepEqual(types(), ['balance.low'])
    reads('60.000000', wallet)
    await check()
    assert.deepEqual(types(), ['balance.low', expected])
  })
}

test('B5: a refused request while out of credits is open and no reminder is due reads nothing and sends nothing', async () => {
  let readsMade = 0
  const key = await rowSetup()
  await alerts.stop()
  alerts = makeAlerts({ emptyRecoveryUsdc: 300_000, balance: async () => { readsMade += 1; return balance } })
  reads('0.010000', null)
  await refuse(key)
  const before = readsMade
  await refuse(key)
  await refuse(key)
  assert.equal(readsMade, before)
  assert.deepEqual(types(), ['balance.empty'])
})

test('B6: an owed alert whose delivery fails is not sent again by a check: the amount is sent once', async () => {
  const key = await rowSetup()
  await alerts.stop()
  alerts = makeAlerts({ emptyRecoveryUsdc: 300_000, retryDelaysMs: [60_000] })
  reads('0.010000', null)
  await refuse(key)
  failures = 1
  reads('0.010000', '0.000000')
  await check()
  assert.deepEqual(asked(), ['balance.empty -'], 'the owed alert failed once')
  const attempts = store.listAlertDeliveries(workspaceId())
  assert.ok(attempts.some((delivery) => !delivery.ok))
  reads('500.000000', '0.000000')
  await check()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'], 'not owed twice: the failed one is not sent again by a check')
})

test('two requests refused in the same moment, with a reminder due and the amount owed, send the amount once', async () => {
  const key = await rowSetup({ repeat: 60 })
  reads('0.010000', null)
  await refuse(key)
  now += 61 * 60_000
  reads('0.010000', '0.000000')
  alerts.outOfCredits(key)
  alerts.outOfCredits(key)
  await settle()
  assert.deepEqual(asked(), ['balance.empty -', 'balance.empty 4999.990000'])
})

test('a check with the credits unread does not wait for the deposit address', async () => {
  await rowSetup()
  let lookups = 0
  await alerts.stop()
  alerts = makeAlerts({ walletAddress: async () => { lookups += 1; return null } })
  balance = null
  await check()
  assert.equal(lookups, 0)
})
