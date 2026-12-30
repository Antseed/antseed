import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import {
  epochHealth, readVerifierHealth, recordDepositSufficient, recordRunHealth, recordSubmitHealth, updateVerifierHealth, verifierHealthPath, warnUnsentPreviousEpoch, type ConfirmationTurn, type SubmitReport, type VerifierHealthV1,
} from '../../verifier/health.js'
import { confirmationsHeldForRecheck, recheckStuckSubmitOnIdle } from '../../cli/commands/verifier/submit.js'
import { resolveAuditPriceCaps } from '../../verifier/audit-price.js'
import { loadVerifierModelCatalog } from '../../verifier/openrouter-catalog.js'
import { recordSubmitOutcome } from '../../verifier/epoch-submission-record.js'
import { ChainUnreadableError } from '../../verifier/errors.js'
import type { ModelVerificationTargetResult } from '../../verifier/model-run.js'
import { PreRunError } from '../../verifier/pre-run-checks.js'
import type { SpendFeedState } from '../spend-feed.js'
import { GatewayStore, type AlertDestinationRecord, type AlertEventGroup } from '../store.js'
import { webhookBody, type AlertTransport } from './channels.js'
import { decimalToUsdc } from '../money.js'
import { GatewayAlerts, type AlertWalletBalance } from './engine.js'
import { verifierIssueEvent, type AlertEvent } from './events.js'
import { checkVerifier, type VerifierSnapshot } from './verifier.js'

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
  balance = { available: '1.000000', wallet: null, stale: false }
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
  balance = { available: '1.000000', wallet: null, stale: false }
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
  balance = { available: '1.000000', wallet: null, stale: false }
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
  balance = { available: '1.000000', wallet: null, stale: false }
  failures = 1
  await alerts.tick()
  await settle()
  balance = { available: '60.000000', wallet: null, stale: false }
  await alerts.tick()
  await waitForResends()
  assert.deepEqual(types(), ['balance.ok'], 'no low-credit alert, and no top-up asked for, after the recovery')

  // Low again; its recovery fails to go out, and credits drop again before the recovery's resend is due.
  balance = { available: '1.000000', wallet: null, stale: false }
  await alerts.tick()
  await settle()
  failures = 1
  balance = { available: '60.000000', wallet: null, stale: false }
  await alerts.tick()
  await settle()
  balance = { available: '2.000000', wallet: null, stale: false }
  await alerts.tick()
  await waitForResends()
  assert.deepEqual(types(), ['balance.ok', 'balance.low', 'balance.low'], 'no recovery after credits dropped again')
})

test('a recovery superseded by the next alert stays dropped after the incident closes again', async () => {
  alerts = makeAlerts({ retryDelaysMs: [30] })
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  const low = { available: '1.000000', wallet: null, stale: false }
  const topped = { available: '60.000000', wallet: null, stale: false }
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
  balance = { available: '1.000000', wallet: null, stale: false }
  await alerts.tick()
  await settle()
  failures = 1
  balance = { available: '60.000000', wallet: null, stale: false }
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
  balance = { available: '1.000000', wallet: null, stale: false }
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

test('verifier incidents alert once each and recover; nothing is read without a subscriber', async () => {
  const healthy: VerifierHealthV1 = {
    version: 1, updatedAt: T0,
    watch: { pid: 1, intervalMs: 10 * 60_000, startedAt: T0, lastTickStartedAt: T0, lastTickFinishedAt: T0 + 1, tickCount: 1 },
    run: { at: T0, ok: true, kind: 'ok', consecutiveRpcErrors: 0, message: null, failedModels: [], depositShortfall: null },
    submit: {
      at: T0, ok: true, kind: 'ok', consecutiveStuckTicks: 0, consecutiveRpcErrors: 0, pendingTxCount: 0, message: null,
      ethBalanceWei: '5000000000000000', auditorAddress: null, unsentPreviousEpoch: null,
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
  assert.equal(sent[0]!.event.data['console_url'], `https://gateway.example.test/console/alerts?workspace=${workspaceId()}`)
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
  submitHealth({ ok: false, kind: 'gas_out', ethBalanceWei: '1' })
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

test('verifier: advancing the clock past an open deadline closes it silently without verifier.deadline_ok', async () => {
  const freshWatch = () => ({ pid: 1, intervalMs: 600_000, startedAt: T0 - 10_000, lastTickStartedAt: now - 5_000, lastTickFinishedAt: now - 1_000, tickCount: 1 })
  const epochEndsAt = Math.floor(now / 1_000) + 3_600 // 1h left in epoch 7
  let health: VerifierHealthV1 = {
    version: 1, updatedAt: now,
    watch: freshWatch(),
    epoch: { epoch: '7', endsAt: epochEndsAt, unsubmittedModels: ['model-a'], confirmationCheckedAt: null },
  }
  alerts = makeAlerts({ verifier: async () => ({ health: { ...health, watch: freshWatch() }, watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }

  // Opens deadline_risk in epoch 7.
  assert.deepEqual(await tick(), ['verifier.deadline_risk'])
  assert.ok(store.getAlertIncident(workspaceId(), 'verifier.deadline_risk:7'))

  // Clock advances past epoch 7's end without submitting model-a: no false verifier.deadline_ok!
  now += 2 * 3_600_000
  assert.deepEqual(await tick(), [], 'expiry must not send verifier.deadline_ok')
  assert.equal(store.getAlertIncident(workspaceId(), 'verifier.deadline_risk:7'), null)

  // Even if gateway ticks only after epoch 8 has started with an open epoch-7 deadline, no false verifier.deadline_ok!
  now = T0
  health = { ...health, epoch: { epoch: '7', endsAt: Math.floor(now / 1_000) + 3_600, unsubmittedModels: ['model-a'], confirmationCheckedAt: null } }
  assert.deepEqual(await tick(), ['verifier.deadline_risk'])
  now += 2 * 3_600_000
  health = {
    ...health,
    epoch: { epoch: '8', endsAt: Math.floor(now / 1_000) + 24 * 3_600, unsubmittedModels: [], confirmationCheckedAt: null },
  }
  assert.deepEqual(await tick(), [], 'epoch rollover closes prior epoch deadline silently without verifier.deadline_ok')
  assert.equal(store.getAlertIncident(workspaceId(), 'verifier.deadline_risk:7'), null)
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

/** One confirmation whose turn ends `left` seconds after `chainNow`; none for null. */
const turnIn = (left: number | null, chainNow: number): ConfirmationTurn[] => (left === null ? [] : [{ id: 'a', endsAt: chainNow + left }])

test('verifier: a confirmation whose turn passed is no recovery, even when the scan after it came before the gateway looked', async () => {
  const window = { epoch: '7', endsAt: Math.floor(now / 1_000) + 100 * 3_600 }
  const scan = (left: number | null) => updateVerifierHealth(dir, (current) => ({
    epoch: epochHealth(current.epoch, { ...window, confirmations: turnIn(left, Math.floor(now / 1_000)), confirmationCheckedAt: now }, now),
  }), now)
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }

  for (const next of [null, 8 * 3_600]) {
    await scan(3_600)
    assert.deepEqual(await tick(), ['verifier.deadline_risk'])
    now += 3_601_000
    await scan(next)
    assert.deepEqual(await tick(), [], 'the turn passed unanswered')
    assert.deepEqual(store.listAlertIncidents(workspaceId()), [])
    now += 1_000
  }

  // A later confirmation answered in time still ends with a recovery.
  await scan(3_600)
  assert.deepEqual(await tick(), ['verifier.deadline_risk'])
  now += 1_800_000
  await scan(null)
  assert.deepEqual(await tick(), ['verifier.deadline_ok'])
})

test('verifier: a confirmation turn that passed on the chain is no recovery when an RPC behind the chain reported its countdown', async () => {
  const chainNow = Math.floor(now / 1_000)
  const window = { epoch: '7', endsAt: chainNow + 100 * 3_600 }
  const scan = (left: number | null, confirmationChainNow: number) => updateVerifierHealth(dir, (current) => ({
    epoch: epochHealth(current.epoch, { ...window, confirmations: turnIn(left, confirmationChainNow), confirmationCheckedAt: now, confirmationChainNow }, now),
  }), now)
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }

  // The turn ends 600 s from now, but the block read is 10 s old, so 610 s seem left.
  await scan(610, chainNow - 10)
  assert.deepEqual(await tick(), ['verifier.deadline_risk'])
  // 603 s later the chain is past the end of the turn, which belongs to another auditor now.
  now += 603_000
  await scan(null, chainNow + 602)
  assert.deepEqual(await tick(), [], 'the turn passed unanswered')
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [])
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
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }
  await recordRunHealth(dir, { ...none(), failedModels: new Map([['model-a', 'out of credit']]) }, now)
  assert.deepEqual(await tick(), ['verifier.run_failed'])
  await recordRunHealth(dir, { ...none(), failureWaits: true }, now)
  assert.deepEqual(await tick(), [])
  await recordRunHealth(dir, { ...none(), error: new ChainUnreadableError('no chain') }, now)
  await recordRunHealth(dir, { ...none(), failureWaits: true }, now)
  assert.deepEqual(await tick(), [], 'nor after an RPC error in between')
  assert.match((await alerts.verifierSummary())!.issues[0]!.message, /model-a: out of credit/)
  await recordRunHealth(dir, none(), now)
  assert.deepEqual(await tick(), ['verifier.run_ok'])
  await recordRunHealth(dir, { ...none(), error: new Error('buyer proxy is not connected') }, now)
  assert.deepEqual(await tick(), ['verifier.run_failed'])
  await recordRunHealth(dir, { ...none(), failureWaits: true }, now)
  assert.deepEqual([await tick(), store.getAlertIncident(workspaceId(), 'verifier.run_failed') !== null], [[], true], 'nobody checked its cause')
  await updateVerifierHealth(dir, () => ({ epoch: { epoch: '8', endsAt: 2e9, unsubmittedModels: [], confirmationCheckedAt: now } }))
  await recordRunHealth(dir, { ...none(), failureWaits: true }, now)
  assert.deepEqual([await tick(), store.getAlertIncident(workspaceId(), 'verifier.run_failed')], [[], null], 'closed without a recovery in the next epoch')
})

test('verifier: an incident that ends while no destination takes verifier alerts is closed without a word', async () => {
  const none = { failedModels: new Map<string, string>(), depositShortfall: null }
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  const only = destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }
  const open = () => store.getAlertIncident(workspaceId(), 'verifier.run_failed') !== null
  const fail = () => recordRunHealth(dir, { ...none, error: new Error('buyer proxy is not connected') }, now)
  await fail()
  assert.deepEqual(await tick(), ['verifier.run_failed'])
  store.updateAlertDestination(only.id, { enabled: false })
  assert.deepEqual([await tick(), open()], [[], true], 'still failing')
  await recordRunHealth(dir, none, now)
  assert.deepEqual([await tick(), open()], [[], false])
  store.updateAlertDestination(only.id, { enabled: true })
  assert.deepEqual(await tick(), [])
  await fail()
  assert.deepEqual(await tick(), ['verifier.run_failed'], 'a new failure alerts again')
})

test('verifier: a gateway that starts during the scan that finds a turn passed sends no recovery', async () => {
  const chainNow = Math.floor(now / 1_000)
  const window = { epoch: '7', endsAt: chainNow + 100 * 3_600 }
  const write = (scan: { confirmations: ConfirmationTurn[]; confirmationCheckedAt: number; confirmationChainNow: number }) => (
    updateVerifierHealth(dir, (current) => ({ epoch: epochHealth(current.epoch, { ...window, ...scan }, now) }), now)
  )
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }

  await write({ confirmations: turnIn(610, chainNow - 10), confirmationCheckedAt: now, confirmationChainNow: chainNow - 10 })
  now += 603_000
  const scanStart = now
  now += 1_000
  assert.deepEqual(await tick(), ['verifier.deadline_risk'], 'opened after the scan started, on the old countdown')
  now += 2_000
  await write({ confirmations: [], confirmationCheckedAt: scanStart, confirmationChainNow: chainNow + 602 })
  assert.deepEqual(await tick(), [], 'the turn passed unanswered')
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [])
})

test('verifier: a stuck transaction stays open across an RPC error until none is pending', async () => {
  const stuck = { errors: [], auditorAddress: '0x00000000000000000000000000000000000000Aa', pendingTxCount: 1 }
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => {
    sent = []; await alerts.tick(); await settle()
    return [types(), store.getAlertIncident(workspaceId(), 'verifier.submit_failed') !== null]
  }
  const rpcError = () => recordSubmitHealth(dir, { errors: [{ error: new ChainUnreadableError('no chain') }] }, now)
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
  assert.deepEqual(await tick(), [['verifier.submit_ok'], false])

  // An RPC outage right after the first sighting is alerted itself.
  await recordSubmitHealth(dir, stuck, now)
  await rpcError()
  await rpcError()
  assert.deepEqual(await tick(), [['verifier.submit_failed'], true])
})

test('verifier: a submit failure whose results are on-chain by now closes without a recovery', async () => {
  const failed = { errors: [{ error: new Error('PINATA_JWT is required') }] }
  const idle = { errors: [], idle: true }
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return types() }
  const open = () => store.getAlertIncident(workspaceId(), 'verifier.submit_failed') !== null

  await recordSubmitHealth(dir, failed, now)
  assert.deepEqual(await tick(), ['verifier.submit_failed'])
  await recordSubmitHealth(dir, idle, now)
  assert.deepEqual([await tick(), open()], [[], true], 'results held or missing: the failure stands')
  // Also when the gateway looks only after another submit with nothing to send.
  await recordSubmitHealth(dir, { ...idle, epochOnChain: true }, now)
  await recordSubmitHealth(dir, idle, now)
  assert.deepEqual([await tick(), open()], [[], false])

  // RPC errors in between neither hide the failure nor end it.
  const rpcError = { errors: [{ error: new ChainUnreadableError('no chain') }] }
  await recordSubmitHealth(dir, failed, now)
  assert.deepEqual(await tick(), ['verifier.submit_failed'])
  for (const report of [rpcError, rpcError, idle]) {
    await recordSubmitHealth(dir, report, now)
    assert.deepEqual([await tick(), open()], [[], true])
    assert.deepEqual((await alerts.verifierSummary())!.issues.map((issue) => issue.code), ['verifier.submit_failed'])
  }
  // Nor does one after the quiet end, before the gateway looks, turn it into a recovery.
  for (const report of [{ ...idle, epochOnChain: true }, rpcError, idle]) await recordSubmitHealth(dir, report, now)
  assert.deepEqual([await tick(), open()], [[], false])

  await recordSubmitHealth(dir, failed, now)
  assert.deepEqual(await tick(), ['verifier.submit_failed'])
  await recordSubmitHealth(dir, { errors: [], sent: true }, now)
  assert.deepEqual(await tick(), ['verifier.submit_ok'], 'a real send still says so')
})

test('verifier: alerts link to the default workspace, the one that shows them', async () => {
  alerts = makeAlerts({ verifier: async () => ({ health: { version: 1, updatedAt: now, watch: { pid: 1, intervalMs: 60_000, startedAt: 1, lastTickStartedAt: 1, lastTickFinishedAt: 1, tickCount: 1 } }, watchAlive: false }) })
  destination(['verifier'])
  await alerts.tick()
  await settle()
  assert.equal(sent[0]!.event.data['console_url'], `https://gateway.example.test/console/alerts?workspace=${workspaceId()}`)
})

test('verifier: a one-time notice that a restart cut off gets the resends it had left, and is sent no second time', async () => {
  await recordSubmitHealth(dir, { errors: [], epoch: { epoch: '8', endsAt: Math.floor(now / 1_000) + 24 * 3_600 }, unsentPreviousEpoch: { epoch: '7', summary: 'model-a: failed' } }, now)
  const verifier = async () => ({ health: await readVerifierHealth(dir), watchAlive: true })
  const dest = destination(['verifier'])
  const tick = async () => { await alerts.tick(); await settle() }
  const attempts = () => store.listAlertDeliveries(workspaceId()).map(({ ok, destinationId }) => [ok, destinationId === dest.id])
  // Two resends are allowed, long after the gateway stops.
  const gateway = async () => { await alerts.stop(); alerts = makeAlerts({ verifier, retryDelaysMs: [DAY, DAY] }); await tick() }
  failures = 2
  await gateway()
  assert.deepEqual([types(), attempts()], [[], [[false, true]]])
  // Added after the notice, so it was never due it.
  now += 60_000
  destination(['verifier'])
  await tick()
  assert.equal(attempts().length, 1, 'its resend still waits in this process')

  await gateway()
  assert.deepEqual([types(), attempts().length], [[], 2], 'taken up after the restart')
  await gateway()
  assert.deepEqual(types(), ['verifier.submit_failed'])
  const log = store.listAlertDeliveries(workspaceId())
  assert.deepEqual([log.map((entry) => entry.ok), new Set(log.map((entry) => entry.eventId)).size], [[true, false, false], 1], 'one event for the receiver')
  assert.equal(log[0]!.eventId, sent[0]!.event.id)
  await tick()
  await gateway()
  assert.equal(types().length, 1, 'delivered: a later restart sends nothing')
})

test('verifier: a delivered one-time notice is not sent again after the workspace is renamed and the gateway restarts', async () => {
  await recordSubmitHealth(dir, { errors: [], epoch: { epoch: '8', endsAt: Math.floor(now / 1_000) + 24 * 3_600 }, unsentPreviousEpoch: { epoch: '7', summary: 'model-a: failed' } }, now)
  const verifier = async () => ({ health: await readVerifierHealth(dir), watchAlive: true })
  destination(['verifier'])
  const gateway = async () => { await alerts.stop(); alerts = makeAlerts({ verifier, retryDelaysMs: [DAY] }); await alerts.tick(); await settle() }
  failures = 1
  await gateway()
  store.updateWorkspace(workspaceId(), { name: 'Renamed once' })
  await gateway()
  assert.deepEqual(types(), ['verifier.submit_failed'], 'the resend it had left')
  const log = store.listAlertDeliveries(workspaceId())
  assert.deepEqual([log.map(({ ok }) => ok), new Set(log.map(({ eventId }) => eventId)).size], [[true, false], 1], 'one event for the receiver')

  store.updateWorkspace(workspaceId(), { name: 'Renamed twice' })
  await gateway()
  assert.deepEqual([types().length, store.listAlertDeliveries(workspaceId()).length], [1, 2])
})

test('verifier: a one-time notice whose resends were used up, or that has left the snapshot, is not taken up after a restart', async () => {
  const epoch = { epoch: '8', endsAt: Math.floor(now / 1_000) + 24 * 3_600 }
  await recordSubmitHealth(dir, { errors: [], epoch, unsentPreviousEpoch: { epoch: '7', summary: 'model-a: failed' } }, now)
  const verifier = async () => ({ health: await readVerifierHealth(dir), watchAlive: true })
  destination(['verifier'])
  const gateway = async (retryDelaysMs: number[]) => { await alerts.stop(); alerts = makeAlerts({ verifier, retryDelaysMs }); await alerts.tick(); await settle() }
  failures = 1
  await gateway([])
  await gateway([])
  assert.deepEqual([types(), store.listAlertDeliveries(workspaceId()).length], [[], 1])
  await recordSubmitHealth(dir, { errors: [], epoch: { ...epoch, epoch: '9' } }, now)
  await gateway([DAY])
  assert.deepEqual([types(), store.listAlertDeliveries(workspaceId()).length], [[], 1])
})

test('verifier: a reference catalog that is no JSON is alerted without a word of what it answered', async () => {
  const marker = 'HARMLESS-MARKER-7f3a'
  const answers = [`${marker} <html>`, `{"data": ${marker}}`, `<html>\n${marker}\n</html>`]
  for (const [index, answer] of answers.entries()) {
    const fetchCatalog = (async () => new Response(answer, { status: 200 })) as typeof fetch
    const config = { referenceEndpoint: { baseUrl: 'https://openrouter.ai/api/v1' } } as never
    const { unpriced } = await resolveAuditPriceCaps(config, ['no-such-model'], () => loadVerifierModelCatalog(config, fetchCatalog, { retryDelayMs: 0 }))
    const reason = unpriced.get('no-such-model')!
    assert.match(reason, /was not valid JSON/, 'the local log keeps the parser\'s words')
    if (index === 0) assert.match(reason, /HARMLESS/)
    now += DAY
    await recordRunHealth(dir, { failedModels: unpriced, depositShortfall: null }, now)
    assert.doesNotMatch(readFileSync(verifierHealthPath(dir), 'utf8'), /HARMLESS|MARKER|html/, `health.json, answer ${index}`)
    const health = (await readVerifierHealth(dir))!
    assert.match(health.run!.message!, /Reference catalog returned invalid JSON/)
    const issue = checkVerifier({ health, watchAlive: true }, now).issues.find(({ type }) => type === 'verifier.run_failed')!
    const event = verifierIssueEvent({ id: 'w', name: 'Default' }, issue, null, now)
    assert.match(webhookBody(event), /Reference catalog returned invalid JSON/)
    assert.doesNotMatch(webhookBody(event) + JSON.stringify(event), /HARMLESS|MARKER|html/, `alert, answer ${index}`)
    // An error that ends the whole run says no more.
    await recordRunHealth(dir, { failedModels: new Map(), depositShortfall: null, error: new Error(reason) }, now)
    assert.doesNotMatch(readFileSync(verifierHealthPath(dir), 'utf8'), /HARMLESS|MARKER|html/)
  }
})

test('verifier: a confirmation that becomes due alerts while a submission warning and an earlier confirmation are open, with reminders off', async () => {
  const chainNow = () => Math.floor(now / 1_000)
  const window = { epoch: '7', endsAt: chainNow() + 90 * 60 }
  const [first, second] = [{ id: 'a', endsAt: chainNow() + 60 * 60 }, { id: 'b', endsAt: chainNow() + 80 * 60 }]
  const scan = (confirmations: ConfirmationTurn[]) => updateVerifierHealth(dir, (current) => ({
    epoch: epochHealth(current.epoch, { ...window, unsubmittedModels: ['model-a'], confirmations, confirmationCheckedAt: now, confirmationChainNow: chainNow() }, now),
  }), now)
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  assert.equal(store.getAlertSettings(workspaceId()).verifierRepeatMinutes, null)
  const tick = async () => { sent = []; await alerts.tick(); await settle(); return sent.map(({ event }) => `${event.type}: ${event.message}`) }

  await scan([])
  assert.match((await tick()).join('\n'), /^verifier\.deadline_risk: Epoch 7 ends in 1 h 30 min and 1 model is not submitted: model-a\. [^\n]*$/)
  now += 60_000
  await scan([first])
  assert.match((await tick()).join('\n'), /^verifier\.deadline_risk: A DIFF waits for this auditor’s confirmation, due in 59 min\. [^\n]*$/)
  now += 60_000
  await scan([first, second])
  assert.match((await tick()).join('\n'), /^verifier\.deadline_risk: 2 DIFFs wait for this auditor’s confirmation, the first due in 58 min\. [^\n]*$/)
  assert.doesNotMatch(JSON.stringify(sent[0]!.event), /:confirmation:/, 'which seller it is stays on this host')
  now += 60_000
  await scan([second, first])
  assert.deepEqual(await tick(), [], 'the same turns, read again')
  assert.deepEqual((await alerts.verifierSummary())!.issues.map(({ title }) => title), ['Verifier deadline is close', 'Verifier confirmation is due soon'])

  // One is settled: its recovery does not claim that nothing is due, and the others stay open without a word.
  await scan([second])
  assert.deepEqual(await tick(), ['verifier.deadline_ok: A DIFF confirmation that was close to its deadline no longer waits for this auditor.'])
  assert.equal(store.listAlertIncidents(workspaceId()).length, 2)
  now += 80 * 60_000
  await scan([])
  assert.deepEqual([await tick(), store.listAlertIncidents(workspaceId()).length], [[], 1], 'the other one\'s turn passed')
})

test('verifier: a resend about several confirmations says only what is still due, with the attempts it had left', async () => {
  const chainNow = Math.floor(now / 1_000)
  const turns = [{ id: 'a', endsAt: chainNow + 3_600 }, { id: 'b', endsAt: chainNow + 2 * 3_600 }]
  const scan = (confirmations: ConfirmationTurn[], known?: VerifierHealthV1['epoch']) => epochHealth(known, { epoch: '7', endsAt: chainNow + 100 * 3_600, confirmations }, now)
  // Kept in memory, so both checks are over long before the resend.
  let epoch = scan(turns)
  alerts = makeAlerts({ verifier: async () => ({ health: { version: 1, updatedAt: now, epoch }, watchAlive: true }), retryDelaysMs: [250, DAY] })
  destination(['verifier'])
  const attempts = () => store.listAlertDeliveries(workspaceId()).filter(({ eventType }) => eventType === 'verifier.deadline_risk')
  failures = 1
  await alerts.tick()
  await settle()
  assert.deepEqual([types(), failures], [[], 0], 'the first attempt failed')
  now += 60_000
  epoch = scan(turns.slice(1), epoch)
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['verifier.deadline_ok'])
  failures = 1
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.deepEqual([types(), attempts().length], [['verifier.deadline_ok'], 2], 'the resend was the second attempt, and the third waits a day')

  // The same with a resend that arrives.
  store.closeAlertIncident(workspaceId(), store.listAlertIncidents(workspaceId())[0]!.incident)
  sent = []
  await alerts.stop()
  alerts = makeAlerts({ verifier: async () => ({ health: { version: 1, updatedAt: now, epoch }, watchAlive: true }), retryDelaysMs: [250] })
  epoch = scan(turns)
  failures = 1
  await alerts.tick()
  await settle()
  now += 60_000
  epoch = scan(turns.slice(1), epoch)
  await alerts.tick()
  await settle()
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.deepEqual(types(), ['verifier.deadline_ok', 'verifier.deadline_risk'])
  const { event } = sent[1]!
  assert.match(event.message, /^A DIFF waits for this auditor’s confirmation, due in 1 h 58 min\. /)
  assert.equal(event.data['confirmation_remaining_seconds'], 2 * 3_600 - 120)
  assert.deepEqual(attempts().slice(0, 2).map(({ ok, eventId }) => [ok, eventId === event.id]), [[true, true], [false, true]], 'one event for the receiver')
})

test('verifier: a deadline read as slightly further away by an RPC behind the chain is not alerted twice', async () => {
  const chainNow = Math.floor(now / 1_000)
  const turn = { id: 'a', endsAt: chainNow + 3 * 3_600 }
  const scan = (confirmationChainNow: number) => updateVerifierHealth(dir, (current) => ({
    epoch: epochHealth(current.epoch, { epoch: '7', endsAt: chainNow + 100 * 3_600, confirmations: [turn], confirmationCheckedAt: now, confirmationChainNow }, now),
  }), now)
  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  for (const lag of [0, 20, 0]) {
    await scan(chainNow - lag)
    await alerts.tick()
    await settle()
  }
  assert.deepEqual(types(), ['verifier.deadline_risk'])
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
    ...held, { model: 'model-b', reason: 'window-open', detail: 'model-b 4242: its audit window is still open' },
  ])
  const printed: string[] = []
  const notice = await warnUnsentPreviousEpoch(dir, 8n, (text) => printed.push(text))
  assert.match(printed.join(), /model-a c0ffee123456: confirmation held for its re-check; model-b 4242: /, 'the operator can look it up')
  assert.equal(notice!.summary, 'model-a: confirmation held for its re-check; model-b: held while its audit window was open')

  alerts = makeAlerts({ verifier: async () => ({ health: await readVerifierHealth(dir), watchAlive: true }) })
  destination(['verifier'])
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['verifier.submit_failed'])
  const { event } = sent[0]!
  assert.match(event.message, /model-a: confirmation held for its re-check; model-b: held while its audit window was open\. /)
  for (const text of [webhookBody(event), JSON.stringify(event), JSON.stringify(await alerts.verifierSummary()), readFileSync(verifierHealthPath(dir), 'utf8')]) {
    assert.doesNotMatch(text, /c0ffee|4242/)
  }
})
