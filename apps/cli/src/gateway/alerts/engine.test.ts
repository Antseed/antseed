import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import {
  epochHealth, readVerifierHealth, recordDepositSufficient, recordRunHealth, recordSubmitHealth, updateVerifierHealth, verifierHealthPath, warnUnsentPreviousEpoch,
  type SubmitReport, type VerifierHealthV1,
} from '../../verifier/health.js'
import { confirmationsHeldForRecheck, recheckStuckSubmitOnIdle } from '../../cli/commands/verifier/submit.js'
import { recordSubmitOutcome } from '../../verifier/epoch-submission-record.js'
import { ChainUnreadableError } from '../../verifier/errors.js'
import type { ModelVerificationTargetResult } from '../../verifier/model-run.js'
import { PreRunError } from '../../verifier/pre-run-checks.js'
import type { SpendFeedState } from '../spend-feed.js'
import { GatewayStore, type AlertDestinationRecord, type AlertEventGroup, type ApiKeyRecord } from '../store.js'
import { webhookBody, type AlertTransport } from './channels.js'
import { decimalToUsdc } from '../money.js'
import { GatewayAlerts, type AlertWalletBalance } from './engine.js'
import type { AlertEvent } from './events.js'
import type { VerifierSnapshot } from './verifier.js'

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
    // No fee and no minimum, unless a test sets them: the amounts here are the shortfall itself.
    balance: async () => balance && { address: `0x${'11'.repeat(20)}`, sweep: { fee: '0.000000', minimum: '0.000000' }, ...balance },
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
  assert.match(event.message, /can't say how much to add/)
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
  assert.match(event.message, /can't say how much to add/)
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

test('verifier incidents alert once each and recover; nothing is read without a subscriber', async () => {
  const healthy: VerifierHealthV1 = {
    version: 1, updatedAt: T0,
    watch: { pid: 1, intervalMs: 10 * 60_000, startedAt: T0, lastTickStartedAt: T0, lastTickFinishedAt: T0 + 1, tickCount: 1 },
    run: { at: T0, ok: true, kind: 'ok', consecutiveRpcErrors: 0, message: null, failedModels: [], depositShortfall: null },
    submit: {
      at: T0, ok: true, kind: 'ok', consecutiveStuckTicks: 0, consecutiveRpcErrors: 0, pendingTxCount: 0, message: null,
      ethBalanceWei: '5000000000000000', auditorAddress: null, gasOut: null, unsentPreviousEpoch: null,
    },
  }
  let snapshot: VerifierSnapshot | null = { health: healthy, watchAlive: false }
  let reads = 0
  alerts = makeAlerts({ verifier: async () => { reads += 1; return snapshot } })
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }

  destination(['balance'])
  assert.deepEqual(await tick(), [])
  assert.equal(reads, 0)

  destination(['verifier'])
  assert.deepEqual(await tick(), ['verifier.stopped'])
  assert.equal(sent[0]!.event.title, 'Default: verifier stopped')
  assert.equal(sent[0]!.event.data['console_url'], 'https://gateway.example.test/console/alerts')
  assert.deepEqual(await tick(), [], 'once while it stays stopped')
  snapshot = { health: healthy, watchAlive: true }
  assert.deepEqual(await tick(), ['verifier.running'])
  assert.deepEqual(await tick(), [])

  // Low gas gives way to out of gas without a recovery; enough ETH ends both with one.
  const submitHealth = (change: Partial<NonNullable<VerifierHealthV1['submit']>>) => {
    snapshot = { health: { ...healthy, submit: { ...healthy.submit!, ...change } }, watchAlive: true }
  }
  submitHealth({ ethBalanceWei: '1' })
  assert.deepEqual(await tick(), ['verifier.gas_low'])
  submitHealth({ ok: false, kind: 'gas_out', ethBalanceWei: '1', gasOut: { balanceWei: '1' } })
  assert.deepEqual(await tick(), ['verifier.gas_out'])
  assert.equal(store.getAlertIncident(workspaceId(), 'verifier.gas_low'), null)
  submitHealth({})
  assert.deepEqual(await tick(), ['verifier.gas_ok'])

  // Lost results are said once per epoch, even with reminders on, and end quietly.
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: null, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null, verifierRepeatMinutes: 5 })
  submitHealth({ unsentPreviousEpoch: { epoch: '6', summary: 'model-a' } })
  assert.deepEqual(await tick(), ['verifier.submit_failed'])
  now += 4 * 60_000
  assert.deepEqual(await tick(), [])
  now += 4 * 60_000
  assert.deepEqual(await tick(), [])
  submitHealth({})
  assert.deepEqual(await tick(), [])
  assert.equal(store.getAlertIncident(workspaceId(), 'verifier.epoch_unsent:6'), null)

  // The verifier is retired while something is open: that closes without a word, and stays closed if it comes back.
  snapshot = { health: healthy, watchAlive: false }
  assert.deepEqual(await tick(), ['verifier.stopped'])
  snapshot = null
  assert.deepEqual(await tick(), [])
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [])
  assert.equal(await alerts.verifierSummary(), null)
  snapshot = { health: healthy, watchAlive: true }
  assert.deepEqual(await tick(), [])
})

test('a verifier that cannot be read preserves incidents and reports a read-error summary instead of null', async () => {
  destination(['verifier'])
  store.openAlertIncident(workspaceId(), 'verifier.stopped')
  alerts = makeAlerts({ verifier: async () => { throw new Error('EACCES: /private/verifier/health.json') } })
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])
  assert.equal(store.listAlertIncidents(workspaceId()).length, 1)

  const summary = await alerts.verifierSummary()
  assert.ok(summary !== null, 'distinct from absent verifier (null)')
  assert.equal(summary.running, false)
  assert.ok(summary.readError)
  assert.equal(summary.readError.includes('/private/verifier'), false, 'never leaks raw local path')
  assert.equal(summary.issues[0]?.code, 'verifier.unreadable')
  assert.equal(summary.issues[0]?.title, 'Verifier monitoring unavailable')
})

test('only the default workspace receives host verifier alerts, and stale verifier incidents elsewhere close quietly', async () => {
  const other = store.createWorkspace({ name: 'Second', buyerIdentity: 'second' })
  const health: VerifierHealthV1 = {
    version: 1, updatedAt: T0,
    watch: { pid: 1, intervalMs: 600_000, startedAt: T0, lastTickStartedAt: T0, lastTickFinishedAt: T0 + 1, tickCount: 1 },
  }
  let reads = 0
  let watchAlive = false
  alerts = makeAlerts({ verifier: async () => { reads += 1; return { health, watchAlive } } })
  destination(['verifier'])
  // Even if a non-default workspace somehow has a verifier destination or stale incident in SQLite, it must not get host alerts.
  store.createAlertDestination({ workspaceId: other.id, kind: 'webhook', label: 'Second', target: 'https://hooks.example.test/y', secret: 'whsec_test', events: ['verifier'], enabled: true })
  store.openAlertIncident(other.id, 'verifier.stopped')
  const tick = async () => { sent = []; reads = 0; await alerts.tick(); await settle(); return sent.map(({ event }) => `${event.workspace.name} ${event.type}`).sort() }
  assert.deepEqual(await tick(), ['Default verifier.stopped'])
  assert.equal(reads, 1)
  assert.equal(store.getAlertIncident(other.id, 'verifier.stopped'), null, 'stale verifier incident on non-default workspace is cleared')
  watchAlive = true
  assert.deepEqual(await tick(), ['Default verifier.running'])
  assert.equal(reads, 1)
})

test('verifier: a completed one-shot watch never falsely resolves an open verifier.stopped incident', async () => {
  let health: VerifierHealthV1 = {
    version: 1, updatedAt: now,
    watch: { pid: 1, intervalMs: 600_000, startedAt: now - 10_000, lastTickStartedAt: now - 5_000, lastTickFinishedAt: now - 1_000, tickCount: 1 },
  }
  let watchAlive = false
  alerts = makeAlerts({ verifier: async () => ({ health, watchAlive }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return sent.map(({ event }) => event.type) }

  assert.deepEqual(await tick(), ['verifier.stopped'])
  // Operator runs a single `verifier watch --once` tick and it exits cleanly.
  health = { ...health, watch: { ...health.watch!, once: true } }
  assert.deepEqual(await tick(), [], 'one-shot exit must not emit verifier.running')
  assert.ok(store.getAlertIncident(workspaceId(), 'verifier.stopped'), 'stopped incident remains open until continuous watch resumes')

  // Starting continuous watch again resolves verifier.stopped.
  health = { ...health, watch: { ...health.watch!, once: undefined } }
  watchAlive = true
  assert.deepEqual(await tick(), ['verifier.running'])
})

test('verifier: a failed run, a failed submit and a close deadline end without an alert, and alert again next time', async () => {
  const chainNow = () => Math.floor(now / 1_000)
  const problems = async (bad: boolean) => {
    await recordRunHealth(dir, { failedModels: new Map(), depositShortfall: null, ...(bad ? { error: new Error('x') } : {}) }, now)
    await recordSubmitHealth(dir, {
      errors: bad ? [{ stage: 'publish', error: new Error('x') }] : [], sent: !bad,
      epoch: { epoch: '7', endsAt: T0 / 1_000 + 3_600 }, unsubmittedModels: bad ? ['model-a'] : [],
      confirmation: { endsAt: bad ? chainNow() + 1_800 : null, checkedAt: now, chainNow: chainNow() },
    }, now)
  }
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }
  const all = ['verifier.run_failed', 'verifier.submit_failed', 'verifier.deadline_risk', 'verifier.deadline_risk']
  for (const bad of [true, false, true]) {
    await problems(bad)
    assert.deepEqual(await tick(), bad ? all : [])
    assert.equal(store.listAlertIncidents(workspaceId()).length, bad ? 4 : 0)
    now += 60_000
  }
  // The epoch and the turn end with nothing done.
  now += 2 * 3_600_000
  assert.deepEqual([await tick(), store.listAlertIncidents(workspaceId()).map(({ incident }) => incident).sort()], [[], ['verifier.run_failed', 'verifier.submit_failed']])
})

test('verifier: results lost at a rollover are still alerted when the next submit succeeded before the gateway looked', async () => {
  const epoch = { epoch: '8', endsAt: Math.floor(now / 1_000) + 24 * 3_600 }
  await recordSubmitHealth(dir, { errors: [], epoch, sent: true, unsentPreviousEpoch: { epoch: '7', summary: 'model-a: failed' } }, now)
  await recordSubmitHealth(dir, { errors: [], epoch, sent: true }, now + 600_000)
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }
  assert.deepEqual(await tick(), ['verifier.submit_failed'])
  assert.equal(sent[0]!.event.data['unsent_epoch'], '7')
  assert.deepEqual(await tick(), [], 'said once')
  assert.deepEqual((await alerts.verifierSummary())!.issues, [], 'the console no longer shows it once a later submit went through')

  // It leaves the snapshot, and the incident closes quietly, once the epoch after the lost one is over.
  await recordSubmitHealth(dir, { errors: [], epoch: { ...epoch, epoch: '9' } }, now + 1_200_000)
  assert.deepEqual(await tick(), [])
  assert.equal(store.getAlertIncident(workspaceId(), 'verifier.epoch_unsent:7'), null)
})

test('verifier: a deposit shortfall ends only once a run found the deposit sufficient, not with a run that had nothing to audit', async () => {
  const none = () => ({ failedModels: new Map<string, string>(), depositShortfall: null })
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }

  await recordRunHealth(dir, { ...none(), error: new PreRunError({ problems: ['deposit: $2.00 needed'], depositShortfall: '$2.00 needed', chainUnreadable: false }) }, now)
  assert.deepEqual(await tick(), ['verifier.deposit_shortfall'])
  await recordRunHealth(dir, none(), now)
  assert.deepEqual(await tick(), [], 'nothing to audit')
  // An RPC failure in between does not make the next idle run a recovery either.
  await recordRunHealth(dir, { ...none(), error: new ChainUnreadableError('no chain') }, now)
  await recordRunHealth(dir, none(), now)
  assert.deepEqual(await tick(), [])
  // Another failure hides it neither in the console nor from the next alerts.
  await recordRunHealth(dir, { ...none(), error: new Error('buyer proxy is not connected') }, now)
  assert.deepEqual(await tick(), ['verifier.run_failed'])
  assert.deepEqual((await alerts.verifierSummary())!.issues.map((issue) => issue.code), ['verifier.deposit_shortfall', 'verifier.run_failed'])
  // Once a run found the deposit sufficient it is over, also when that run fails for another reason.
  await recordDepositSufficient(dir)
  await recordRunHealth(dir, { ...none(), error: new Error('buyer proxy is not connected') }, now)
  assert.deepEqual(await tick(), ['verifier.deposit_ok'])
})

test('verifier: a failed run is over only with a real run, not while its audit waits for the retry', async () => {
  const none = () => ({ failedModels: new Map<string, string>(), depositShortfall: null })
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => {
    sent = []; await alerts.tick(); await settle()
    return [types(), store.getAlertIncident(workspaceId(), 'verifier.run_failed') !== null]
  }
  const error = new Error('buyer proxy is not connected')
  await recordRunHealth(dir, { ...none(), failedModels: new Map([['model-a', 'no reference price']]) }, now)
  assert.deepEqual(await tick(), [['verifier.run_failed'], true])
  await recordRunHealth(dir, { ...none(), failureWaits: true }, now)
  await recordRunHealth(dir, { ...none(), error: new ChainUnreadableError('no chain') }, now)
  await recordRunHealth(dir, { ...none(), failureWaits: true }, now)
  assert.deepEqual(await tick(), [[], true], 'nor after an RPC error in between')
  assert.match((await alerts.verifierSummary())!.issues[0]!.message, /model-a: no reference price/)
  await recordRunHealth(dir, none(), now)
  assert.deepEqual(await tick(), [[], false])
  await recordRunHealth(dir, { ...none(), error }, now)
  assert.deepEqual(await tick(), [['verifier.run_failed'], true])
  await updateVerifierHealth(dir, () => ({ epoch: { epoch: '8', endsAt: 2e9, unsubmittedModels: [], confirmation: null } }))
  await recordRunHealth(dir, { ...none(), failureWaits: true }, now)
  assert.deepEqual(await tick(), [[], false], 'nor is one of an earlier epoch news')
})

test('verifier: an incident that ends while no destination takes verifier alerts is closed without a word', async () => {
  const watch = { pid: 1, intervalMs: 600_000, startedAt: T0, lastTickStartedAt: T0, lastTickFinishedAt: T0 + 1, tickCount: 1 }
  let watchAlive = false
  alerts = makeAlerts({ verifier: async () => ({ health: { version: 1, updatedAt: now, watch }, watchAlive }) })
  const only = destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return [types(), store.getAlertIncident(workspaceId(), 'verifier.stopped') !== null] }
  assert.deepEqual(await tick(), [['verifier.stopped'], true])
  store.updateAlertDestination(only.id, { enabled: false })
  assert.deepEqual(await tick(), [[], true], 'still stopped')
  watchAlive = true
  assert.deepEqual(await tick(), [[], false])
  store.updateAlertDestination(only.id, { enabled: true })
  assert.deepEqual(await tick(), [[], false])
  watchAlive = false
  assert.deepEqual(await tick(), [['verifier.stopped'], true], 'stopping again alerts again')
})

test('verifier: a stuck transaction stays open across an RPC error until none is pending', async () => {
  const stuck = { errors: [], auditorAddress: '0x00000000000000000000000000000000000000Aa', pendingTxCount: 1 }
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => {
    sent = []; await alerts.tick(); await settle()
    return [types(), store.getAlertIncident(workspaceId(), 'verifier.submit_failed') !== null]
  }
  const rpcError = () => recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new ChainUnreadableError('no chain') }] }, now)
  const idle = async (pending: number | null) => {
    const report: SubmitReport = { errors: [], idle: true, epochOnChain: true }
    await recheckStuckSubmitOnIdle({ health: await readVerifierHealth(dir), report, checkPending: async () => pending })
    await recordSubmitHealth(dir, report, now)
  }

  // Seen stuck only once before the RPC error, it is still checked, and alerts when seen again.
  await recordSubmitHealth(dir, stuck, now)
  await rpcError()
  await idle(1)
  assert.deepEqual(await tick(), [[], false])
  await idle(1)
  assert.deepEqual(await tick(), [['verifier.submit_failed'], true])
  await rpcError()
  assert.deepEqual(await tick(), [[], true])
  await idle(null)
  assert.deepEqual(await tick(), [[], true], 'the nonce could not be read')
  await idle(1)
  assert.deepEqual(await tick(), [[], true], 'still pending')
  await rpcError()
  await rpcError()
  await idle(0)
  assert.deepEqual(await tick(), [[], false])

  // An RPC outage right after the first sighting is alerted itself.
  await recordSubmitHealth(dir, stuck, now)
  await rpcError()
  await rpcError()
  assert.deepEqual(await tick(), [['verifier.submit_failed'], true])
})

test('verifier: a submit failure stands until its results are on-chain, whatever RPC errors come in between', async () => {
  const failed = { errors: [{ stage: 'publish' as const, error: new Error('PINATA_JWT is required') }] }
  const rpcError = { errors: [{ stage: 'other' as const, error: new ChainUnreadableError('no chain') }] }
  const idle = { errors: [], idle: true }
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => {
    sent = []; await alerts.tick(); await settle()
    return [types(), store.getAlertIncident(workspaceId(), 'verifier.submit_failed') !== null]
  }
  for (const end of [{ ...idle, epochOnChain: true }, { errors: [], sent: true }]) {
    await recordSubmitHealth(dir, failed, now)
    assert.deepEqual(await tick(), [['verifier.submit_failed'], true])
    for (const report of [idle, rpcError, rpcError, idle]) {
      await recordSubmitHealth(dir, report, now)
      assert.deepEqual(await tick(), [[], true], 'results held or missing')
    }
    // Also when the gateway looks only after another submit with nothing to send.
    for (const report of [end, idle]) await recordSubmitHealth(dir, report, now)
    assert.deepEqual(await tick(), [[], false])
  }
})

test('verifier: a confirmation that becomes due alerts while a submission warning is open, with reminders off', async () => {
  const chainNow = () => Math.floor(now / 1_000)
  const window = { epoch: '7', endsAt: chainNow() + 90 * 60 }
  const first = chainNow() + 60 * 60
  const scan = (endsAt: number | null, lag = 0) => updateVerifierHealth(dir, (current) => ({
    epoch: epochHealth(current.epoch, { ...window, unsubmittedModels: ['model-a'], confirmation: { endsAt, checkedAt: now, chainNow: chainNow() - lag } }),
  }), now)
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  assert.equal(store.getAlertSettings(workspaceId()).verifierRepeatMinutes, null)
  const tick = async () => { sent = []; await alerts.tick(); await settle(); now += 60_000; return sent.map(({ event }) => `${event.type}: ${event.message}`) }

  await scan(null)
  assert.match((await tick()).join('\n'), /^verifier\.deadline_risk: Epoch 7 ends in 1 h 30 min and 1 model is not submitted: model-a\. [^\n]*$/)
  await scan(first)
  assert.match((await tick()).join('\n'), /^verifier\.deadline_risk: A DIFF waits for this auditor’s confirmation, due in 59 min\. [^\n]*$/)
  await scan(first, 20)
  assert.deepEqual(await tick(), [], 'read again, from an RPC behind the chain')
  await scan(first + 1_200)
  assert.deepEqual(await tick(), [], 'the next one joins the open warning')
  assert.deepEqual((await alerts.verifierSummary())!.issues.map(({ title }) => title), ['Verifier deadline is close', 'Verifier confirmation is due soon'])
  await scan(null)
  assert.deepEqual([await tick(), store.listAlertIncidents(workspaceId()).map(({ incident }) => incident)], [[], ['verifier.deadline_risk:7']])
})

test('verifier: a delivery that ends after its destination stopped taking verifier alerts leaves no status behind', async () => {
  let finish: () => void = () => undefined
  const transport: AlertTransport = { send: () => new Promise((resolve) => { finish = resolve }), emailConfigured: () => false }
  const watch = { pid: 1, intervalMs: 600_000, startedAt: T0, lastTickStartedAt: T0, lastTickFinishedAt: T0 + 1, tickCount: 1 }
  alerts = makeAlerts({ transport, verifier: async () => ({ health: { version: 1, updatedAt: now, watch }, watchAlive: false }) })
  const { id } = destination(['balance', 'verifier'])
  await alerts.tick()
  store.updateAlertDestination(id, { events: ['balance'] })
  finish()
  await settle()
  assert.equal(store.listAlertDeliveries(workspaceId()).length, 1)
  assert.equal(store.getAlertDestination(id)!.lastSentAt, null)
})

test('verifier: reminders follow their own setting, whatever the workspace\'s says', async () => {
  const health: VerifierHealthV1 = { version: 1, updatedAt: T0, watch: { pid: 1, intervalMs: 600_000, startedAt: T0, lastTickStartedAt: T0, lastTickFinishedAt: T0 + 1, tickCount: 1 } }
  alerts = makeAlerts({ verifier: async () => ({ health, watchAlive: false }) })
  destination(['balance', 'verifier'])
  balance = { available: '1.00', wallet: '0', stale: false }
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types().sort() }
  const save = (repeatMinutes: number | null, verifierRepeatMinutes?: number | null) => store.setAlertSettings(workspaceId(), {
    lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes, ...(verifierRepeatMinutes === undefined ? {} : { verifierRepeatMinutes }),
  })
  save(null, 60)
  assert.deepEqual(await tick(), ['balance.low', 'verifier.stopped'])
  // A workspace admin saves the workspace's settings, which say nothing about the verifier's.
  save(null)
  now += 61 * 60_000
  assert.deepEqual(await tick(), ['verifier.stopped'], 'the verifier\'s reminder is still on')
  save(60, null)
  now += 61 * 60_000
  assert.deepEqual(await tick(), ['balance.low'])
})

test('verifier: a confirmation held at the end of an epoch is alerted without its seller, who is named only on this host', async () => {
  const peerId = 'c0ffee123456'.padEnd(40, 'd')
  const held = confirmationsHeldForRecheck([
    { model: 'model-a', peerId, state: 'undetermined', action: 'retry', attempts: 1, result: { confirmsDiff: true } as ModelVerificationTargetResult },
  ])
  await mkdir(join(dir, 'runs'), { recursive: true })
  await writeFile(join(dir, 'runs', 'r1.json'), JSON.stringify({
    kind: 'antseed-verifier-run-manifest', runId: `0x${'c'.repeat(64)}`, epoch: '7', completedAt: '2026-11-01T23:50:00.000Z', models: [],
  }))
  await recordSubmitOutcome(dir, '7', [`0x${'c'.repeat(64)}`], [
    ...held, { model: 'model-b', detail: 'model-b 4242: its audit window is still open' },
  ])
  const printed: string[] = []
  const notice = await warnUnsentPreviousEpoch(dir, 8n, (text) => printed.push(text))
  assert.match(printed.join(), /model-a c0ffee123456: confirmation held for its re-check; model-b 4242: /, 'the operator can look it up')
  assert.equal(notice!.summary, '2 item(s) of model-a, model-b not sent')

  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['verifier.submit_failed'])
  const { event } = sent[0]!
  assert.match(event.message, /: 2 item\(s\) of model-a, model-b not sent\. See /)
  for (const text of [webhookBody(event), JSON.stringify(event), JSON.stringify(await alerts.verifierSummary()), readFileSync(verifierHealthPath(dir), 'utf8')]) {
    assert.doesNotMatch(text, /c0ffee|4242/)
  }
})
