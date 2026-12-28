import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import type { SpendFeedState } from '../spend-feed.js'
import { GatewayStore, type AlertDestinationRecord, type AlertEventGroup } from '../store.js'
import type { AlertTransport } from './channels.js'
import { decimalToUsdc } from '../money.js'
import { GatewayAlerts, type AlertWalletBalance } from './engine.js'
import type { AlertEvent } from './events.js'

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.UTC(2026, 10, 10, 12)
const USD = 1_000_000
const ADDRESS = `0x${'11'.repeat(20)}`

let dir: string
let store: GatewayStore
let now: number
let sent: Array<{ destination: AlertDestinationRecord; event: AlertEvent }>
let failures: number
/** What the buyer reports, but for the address. */
type Balance = Omit<AlertWalletBalance, 'address'>
let balance: Balance | null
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
    balance: async () => (balance ? { address: ADDRESS, ...balance } : null),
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

/** A fresh read of these credits and a wallet with nothing in it. */
function creditsWithEmptyWallet(available: string): Balance {
  return { available, wallet: '0.000000', stale: false }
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
const topups = () => sent.map((entry) => entry.event.data['suggested_topup_usd'])

/** Credits alerts at a $100 threshold; returns a key to report out of credits. */
function outOfCreditsSetup({ topupTargetUsdc = null, repeatMinutes = null }: { topupTargetUsdc?: number | null; repeatMinutes?: number | null } = {}) {
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 100 * USD, topupTargetUsdc, limitWarnPercent: null, repeatMinutes })
  return store.createKey({ label: 'App', limits: { daily: null, monthly: null, total: null }, expiresAt: null }).key
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'antseed-alerts-'))
  now = T0
  store = new GatewayStore(dir, () => now)
  sent = []
  failures = 0
  balance = creditsWithEmptyWallet('50.000000')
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

  balance = creditsWithEmptyWallet('60.000000')
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low', 'balance.ok'])

  balance = creditsWithEmptyWallet('9.000000')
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

test('low credits with the wallet unread wait for a read of it, then alert with the right top-up', async () => {
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 100 * USD, topupTargetUsdc: 5000 * USD, limitWarnPercent: null, repeatMinutes: null })
  balance = { available: '60.000000', wallet: null, stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [], 'the wallet may hold the rest')

  balance = { available: '60.000000', wallet: '4400.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [], 'and here it does')

  balance = { available: '60.000000', wallet: '20.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low'])
  assert.equal(sent[0]!.event.data['suggested_topup_usd'], '4920.000000')
})

test('out of credits with the balance unread suggests no top-up', async () => {
  const key = outOfCreditsSetup({ topupTargetUsdc: 5000 * USD })
  balance = { available: '0.010000', wallet: '4400.000000', stale: true }
  alerts.outOfCredits(key)
  await settle()
  assert.deepEqual(types(), ['balance.empty'])
  const empty = sent[0]!.event
  assert.equal(empty.data['available_usd'], null)
  assert.equal(empty.data['funds_usd'], null)
  assert.equal(empty.data['suggested_topup_usd'], null)
  assert.doesNotMatch(empty.message, /Top up \$/)
})

test('out of credits with the wallet unread sends the top-up once when a check reads it, repeats off', async () => {
  const key = outOfCreditsSetup({ topupTargetUsdc: 5000 * USD })
  balance = { available: '0.010000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty'], 'still unread: nothing to add')
  assert.equal(sent[0]!.event.data['suggested_topup_usd'], null)

  // The amount is still owed after a gateway restart.
  await alerts.stop()
  alerts = makeAlerts()
  balance = creditsWithEmptyWallet('0.010000')
  await alerts.tick()
  await alerts.tick()
  alerts.outOfCredits(key)
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.empty'], 'one follow-up')
  assert.equal(sent[1]!.event.data['suggested_topup_usd'], '4999.990000')
  assert.notEqual(sent[1]!.event.id, sent[0]!.event.id, 'a receiver that drops duplicates still takes it')
})

test('out of credits with the wallet unread sends no follow-up when the wallet holds enough, or once it is over', async () => {
  const key = outOfCreditsSetup()
  balance = { available: '0.010000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  balance = { available: '0.010000', wallet: '4400.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty'], 'no top-up is needed')

  balance = { available: '500.000000', wallet: '3900.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [])

  // The next one opens with the wallet read, so its first alert has the amount and nothing is owed.
  balance = creditsWithEmptyWallet('0.010000')
  alerts.outOfCredits(key)
  await settle()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok', 'balance.empty'])
  assert.equal(sent[2]!.event.data['suggested_topup_usd'], '100.040000')
})

test('with repeats on, the top-up is still sent as soon as the wallet is read, and the repeats count from it', async () => {
  const key = outOfCreditsSetup({ repeatMinutes: 30 })
  balance = { available: '0.010000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  now += 10 * 60_000
  balance = creditsWithEmptyWallet('0.010000')
  await alerts.tick()
  await settle()
  assert.deepEqual(sent.map((entry) => entry.event.data['suggested_topup_usd']), [null, '100.040000'])
  now += 29 * 60_000
  await alerts.tick()
  await settle()
  assert.equal(sent.length, 2)
  now += 60_000
  await alerts.tick()
  await settle()
  assert.equal(sent.length, 3)
})

test('a repeat with the wallet unread has no amount and leaves the top-up owed until an alert has it', async () => {
  const key = outOfCreditsSetup({ repeatMinutes: 30 })
  const check = async (minutes: number) => {
    now += minutes * 60_000
    await alerts.tick()
    await settle()
  }
  balance = { available: '0.010000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  await check(10)
  assert.equal(sent.length, 1)
  await check(20)
  assert.deepEqual(topups(), [null, null], 'the repeat is due')
  balance = creditsWithEmptyWallet('0.010000')
  await check(2)
  assert.deepEqual(topups(), [null, null, '100.040000'])
  await check(2)
  assert.equal(sent.length, 3, 'once')

  // A repeat with the wallet unread owes nothing: the top-up already went out.
  balance = { available: '0.010000', wallet: null, stale: false }
  await check(28)
  assert.deepEqual(topups()[3], null)
  balance = creditsWithEmptyWallet('0.010000')
  await check(2)
  assert.equal(sent.length, 4)
})

test('requests refused at once, beside a check, send an owed top-up once', async () => {
  let release = () => {}
  let read: Promise<void> = Promise.resolve()
  alerts = makeAlerts({ balance: async () => { await read; return { address: ADDRESS, ...balance! } } })
  const key = outOfCreditsSetup({ repeatMinutes: 30 })
  balance = { available: '0.000000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  now += 31 * 60_000
  balance = { available: '0.000000', wallet: '40.000000', stale: false }
  // Every read ends at the same moment.
  read = new Promise((resolve) => { release = resolve })
  void alerts.tick()
  for (let i = 0; i < 5; i += 1) alerts.outOfCredits(key)
  await settle()
  release()
  await settle()
  assert.deepEqual(topups(), [null, '60.100000'])
})

test('an out-of-credits alert that closes while a refused request reads the balance does not open again', async () => {
  const key = outOfCreditsSetup({ repeatMinutes: 30 })
  balance = creditsWithEmptyWallet('0.000000')
  alerts.outOfCredits(key)
  await settle()
  now += 31 * 60_000
  let release = () => {}
  const slow = new Promise<AlertWalletBalance>((resolve) => { release = () => resolve({ address: ADDRESS, ...creditsWithEmptyWallet('0.000000') }) })
  let reads = 0
  await alerts.stop()
  alerts = makeAlerts({ balance: async () => (reads += 1) === 1 ? slow : { address: ADDRESS, ...balance! } })
  alerts.outOfCredits(key)
  await settle()
  balance = creditsWithEmptyWallet('150.000000')
  await alerts.tick()
  release()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [])
})

test('while the balance is not confirmed, low credits wait and an out-of-credits alert asks for nothing', async () => {
  const key = outOfCreditsSetup({ repeatMinutes: 30 })
  balance = null
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])
  alerts.outOfCredits(key)
  await settle()
  assert.deepEqual(types(), ['balance.empty'])
  assert.deepEqual([topups()[0], sent[0]!.event.data['available_usd']], [null, null])
  assert.match(sent[0]!.event.message, /pay sellers\. The credits and the USDC in the wallet could not be confirmed, so check before you top up\.$/)
})

test('an out-of-credits alert says to send USDC only when the credits and the wallet hold too little', async () => {
  const key = outOfCreditsSetup()
  const message = async (available: string, wallet: string | null, lowBalanceUsdc: number | null, topupTargetUsdc: number | null = null) => {
    store.setAlertSettings(workspaceId(), { lowBalanceUsdc, topupTargetUsdc, limitWarnPercent: null, repeatMinutes: null })
    balance = { available, wallet, stale: false }
    sent = []
    alerts.outOfCredits(key)
    await settle()
    store.closeAlertIncident(workspaceId(), 'balance.empty')
    return sent[0]!.event.message.replace(/^.* to pay sellers\./, '')
  }
  const send = ` Send USDC on Base to ${ADDRESS}, or add funds in the console.`
  assert.equal(await message('0.000000', '4400.000000', 100 * USD), ' It holds $4400.00 ($0.00 in credits, $4400.00 in the wallet) now. If requests are still refused, add funds in the console. $4400.00 is in the wallet and not yet in the credits.')
  assert.equal(await message('0.000000', '4400.000000', null), ' It holds $4400.00 ($0.00 in credits, $4400.00 in the wallet) now. If requests are still refused, add funds in the console. $4400.00 is in the wallet and not yet in the credits.')
  assert.equal(await message('0.000000', '40.000000', 100 * USD), ` Top up $60.10.${send} $40.00 is in the wallet and not yet in the credits.`)
  assert.equal(await message('5.000000', '0.000000', null), ' It holds $5.00 now. If requests are still refused, add funds in the console.', 'a request can need more than most')
  assert.equal(await message('0.500000', '1.000000', null), `${send} $1.00 is in the wallet and not yet in the credits.`)
  assert.equal(await message('0.000000', '0.200000', 0.1 * USD), ` Top up $1.85.${send} $0.20 is in the wallet and not yet in the credits.`)
  assert.equal(await message('0.000000', '0.000000', null, 0.5 * USD), ` Top up $2.05.${send}`, 'more than the target needs, so not "to reach" it')
  assert.equal(await message('0.000000', null, null), ' The USDC in the wallet could not be confirmed, so check before you top up.')
})

test('a refused request reads no balance when no destination takes credits alerts', async () => {
  let reads = 0
  alerts = makeAlerts({ balance: async () => { reads += 1; return null } })
  const key = outOfCreditsSetup()
  const [ops] = store.listAlertDestinations(workspaceId())
  store.updateAlertDestination(ops!.id, { events: ['limits'] })
  alerts.outOfCredits(key)
  await settle()
  assert.equal(reads, 0)
})

test('a gateway stopped while the balance is read sends and changes nothing', async () => {
  let read = (_available: string) => {}
  const reading = () => new Promise<AlertWalletBalance>((resolve) => { read = (available) => resolve({ address: ADDRESS, ...creditsWithEmptyWallet(available) }) })
  alerts = makeAlerts({ balance: reading })
  const key = outOfCreditsSetup()
  alerts.outOfCredits(key)
  await settle()
  await alerts.stop()
  read('0.000000')
  await settle()
  assert.equal(store.getAlertIncident(workspaceId(), 'balance.empty')!.lastSentAt, null, 'the next start sends it')

  store.touchAlertIncident(workspaceId(), 'balance.empty')
  alerts = makeAlerts({ balance: reading })
  void alerts.tick()
  await settle()
  const stopped = alerts.stop()
  read('500.000000')
  await stopped
  assert.ok(store.getAlertIncident(workspaceId(), 'balance.empty'), 'the next start reports the recovery')
  assert.deepEqual(types(), [])
})

test('an out-of-credits alert whose read was cut short by a restart is sent by the next start', async () => {
  const key = outOfCreditsSetup()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: null, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  for (const reported of [creditsWithEmptyWallet('0.500000'), null]) {
    sent = []
    balance = reported
    alerts = makeAlerts({ balance: () => new Promise(() => {}) })
    alerts.outOfCredits(key)
    await settle()
    await alerts.stop()
    alerts = makeAlerts()
    alerts.outOfCredits(key)
    await alerts.tick()
    await settle()
    await alerts.tick()
    await settle()
    assert.deepEqual(types(), ['balance.empty'])
    store.closeAlertIncident(workspaceId(), 'balance.empty')
  }
})

test('a request refused while a check reads the balance sends out of credits, not low credits too', async () => {
  let release = () => {}
  const read = new Promise<AlertWalletBalance>((resolve) => { release = () => resolve({ address: ADDRESS, ...creditsWithEmptyWallet('0.000000') }) })
  alerts = makeAlerts({ balance: () => read })
  const key = outOfCreditsSetup()
  const tick = alerts.tick()
  await settle()
  alerts.outOfCredits(key)
  await settle()
  // Counts too: a threshold changed during the read.
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 60 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  release()
  await tick
  await settle()
  assert.deepEqual(types(), ['balance.empty'])
  assert.deepEqual(topups(), ['60.050000'])
})

test('a refused request is told although a check that began before it finds enough credits', async () => {
  let release = () => {}
  const read = new Promise<AlertWalletBalance>((resolve) => { release = () => resolve({ address: ADDRESS, available: '2.400000', wallet: '150.000000', stale: false }) })
  alerts = makeAlerts({ balance: () => read })
  const key = outOfCreditsSetup()
  const tick = alerts.tick()
  await settle()
  alerts.outOfCredits(key)
  await settle()
  release()
  await tick
  await settle()
  assert.deepEqual(types(), ['balance.empty'])
})

test('no alert asks for the target while the funds are over the threshold', async () => {
  const key = outOfCreditsSetup()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 100_000_000, topupTargetUsdc: 500_000_000, limitWarnPercent: null, repeatMinutes: null })
  // The second is over at the next check, although the fee of its sweep is still to come.
  for (const [available, wallet] of [['0.400000', '150.000000'], ['2.000000', '98.020000']] as const) {
    sent = []
    balance = { available, wallet, stale: false }
    alerts.outOfCredits(key)
    await settle()
    assert.equal(sent[0]!.event.data['suggested_topup_usd'], '0.000000')
    assert.doesNotMatch(sent[0]!.event.message, /Top up|Send USDC/)
    store.closeAlertIncident(workspaceId(), 'balance.empty')
  }
})

test('a check that ends while a refused request reads the balance leaves the alert to that request', async () => {
  const key = outOfCreditsSetup()
  for (const older of [null, { address: ADDRESS, ...creditsWithEmptyWallet('0.900000') }]) {
    sent = []
    let endCheck = () => {}
    let endRequest = () => {}
    const check = new Promise<AlertWalletBalance | null>((resolve) => { endCheck = () => resolve(older) })
    const request = new Promise<AlertWalletBalance>((resolve) => { endRequest = () => resolve({ address: ADDRESS, ...creditsWithEmptyWallet('0.000000') }) })
    let reads = 0
    alerts = makeAlerts({ balance: () => (reads += 1) === 1 ? check : request })
    const tick = alerts.tick()
    await settle()
    alerts.outOfCredits(key)
    await settle()
    endCheck()
    await tick
    endRequest()
    await settle()
    assert.deepEqual(sent.map(({ event }) => event.data['suggested_topup_usd']), ['100.050000'])
    store.closeAlertIncident(workspaceId(), 'balance.empty')
  }
})

test('a burst of refused requests confirms the balance once', async () => {
  let reads = 0
  alerts = makeAlerts({ balance: async () => { reads += 1; await settle(); return { address: ADDRESS, ...creditsWithEmptyWallet('0.000000') } } })
  const key = outOfCreditsSetup()
  for (let i = 0; i < 20; i++) alerts.outOfCredits(key)
  await settle()
  await settle()
  assert.equal(reads, 1)
  assert.deepEqual(types(), ['balance.empty'])
})

test('out of credits is over only once the credits can pay for a request, not while the USDC waits in the wallet', async () => {
  const key = outOfCreditsSetup()
  balance = creditsWithEmptyWallet('0.500000')
  alerts.outOfCredits(key)
  await settle()
  balance = { available: '0.500000', wallet: '200.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty'])
  balance = creditsWithEmptyWallet('200.500000')
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
})

test('paying what an alert asks, in its data or in its message, is swept in full and ends the alert', async () => {
  const key = outOfCreditsSetup()
  alerts = makeAlerts({ emptyRecoveryUsdc: 1 * USD })
  const sweep = ([credits, wallet]: [number, number]): [number, number] => (wallet >= 1.05 * USD ? [credits + wallet - 0.05 * USD, 0] : [credits, wallet])
  const read = ([credits, wallet]: [number, number]) => ({ available: (credits / USD).toFixed(6), wallet: (wallet / USD).toFixed(6), stale: false })
  const cases = [[0.5, 0, 0.3], [0.5, 0, 1], [0.5, 0, 0.006], [0.5, 0.6, 0.6], [1, 0.9, 0], [10, 0, 0], [10, 9.97, 0], [10, 3.333333, 0], [10, 0, 9.9], [2, 0.7, 1.34], [100, 0, 40]] as const
  for (const [lowBalance, credits, wallet] of cases) {
    for (const amount of [() => topups()[0], () => /Top up \$(\d+\.\d\d)/.exec(sent[0]!.event.message)?.[1]]) {
      sent = []
      store.setAlertSettings(workspaceId(), { lowBalanceUsdc: lowBalance * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
      const held: [number, number] = [Math.round(credits * USD), Math.round(wallet * USD)]
      balance = read(held)
      alerts.outOfCredits(key)
      await settle()
      const paid = Math.round(Number(amount()) * USD)
      // What the wallet held is swept first, if it is enough on its own.
      const [left, waiting] = sweep(held)
      const after = sweep([left, waiting + paid])
      balance = read(after)
      await alerts.tick()
      await settle()
      const setup = `$${credits} in credits, $${wallet} in the wallet, paid ${paid}`
      assert.equal(after[1], 0, `${setup}: nothing waits in the wallet`)
      assert.deepEqual(types(), ['balance.empty', 'balance.ok'], setup)
    }
  }
})

test('a refused request is told although a check that began after it ends first and finds enough credits', async () => {
  const key = outOfCreditsSetup()
  let release = () => {}
  const slow = new Promise<AlertWalletBalance>((resolve) => { release = () => resolve({ address: ADDRESS, ...creditsWithEmptyWallet('0.000000') }) })
  let reads = 0
  alerts = makeAlerts({ balance: async () => (reads += 1) === 1 ? slow : { address: ADDRESS, ...creditsWithEmptyWallet('150.000000') } })
  alerts.outOfCredits(key)
  await settle()
  await alerts.tick()
  release()
  await settle()
  assert.deepEqual(types(), ['balance.empty'])
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])

  // Never sent, and found over only much later: old news.
  store.openAlertIncident(workspaceId(), 'balance.empty')
  now += 24 * 60 * 60_000
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [])
})

test('a low-credits alert under $1 ends over its threshold, so the next drop alerts again', async () => {
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 0.5 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  for (const available of ['0.400000', '0.750000', '0.400000']) {
    balance = creditsWithEmptyWallet(available)
    await alerts.tick()
    await settle()
  }
  assert.deepEqual(types(), ['balance.low', 'balance.ok', 'balance.low'])
  balance = { available: '0.400000', wallet: '0.600000', stale: false }
  await alerts.tick()
  await settle()
  assert.equal(topups()[3], '0.000000', 'a recovery asks for nothing')
})

test('without a threshold or a target, an out-of-credits alert is followed by one that says where to send USDC', async () => {
  const key = outOfCreditsSetup()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: null, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = null
  alerts.outOfCredits(key)
  await settle()
  balance = creditsWithEmptyWallet('0.000000')
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.empty'])
  assert.match(sent[1]!.event.message, new RegExp(`Send USDC on Base to ${ADDRESS}`))
})

test('a threshold lowered during the read counts for low credits', async () => {
  outOfCreditsSetup()
  alerts = makeAlerts({
    balance: async () => {
      store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 40 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
      return { address: ADDRESS, ...balance! }
    },
  })
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])
})

test('a low-credits alert closes without a recovery when the threshold is removed', async () => {
  outOfCreditsSetup()
  await alerts.tick()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: null, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.low'])
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [])
})

test('a workspace deleted during the read gets no alert', async () => {
  const other = store.createWorkspace({ name: 'Other', buyerIdentity: 'other' })
  store.createAlertDestination({ workspaceId: other.id, kind: 'webhook', label: 'Other', target: 'https://example.com/other', secret: 'whsec_test', events: ['balance'], enabled: true })
  const key = store.createKey({ label: 'App', workspaceId: other.id, limits: { daily: null, monthly: null, total: null }, expiresAt: null }).key
  alerts = makeAlerts({ balance: async () => { store.deleteWorkspace(other.id); return { address: ADDRESS, ...balance! } } })
  alerts.outOfCredits(key)
  await settle()
  assert.deepEqual(types(), [])
})

test('reading the balance of one workspace does not hold up another', async () => {
  const waiting: Array<() => void> = []
  alerts = makeAlerts({ balance: () => new Promise((resolve) => { waiting.push(() => resolve({ address: ADDRESS, ...balance! })) }) })
  outOfCreditsSetup()
  const other = store.createWorkspace({ name: 'Other', buyerIdentity: 'other' }).id
  store.createAlertDestination({ workspaceId: other, kind: 'webhook', label: 'Other', target: 'https://example.com/other', secret: 'whsec_test', events: ['balance'], enabled: true })
  store.setAlertSettings(other, { lowBalanceUsdc: 100 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  const tick = alerts.tick()
  await settle()
  assert.equal(waiting.length, 2)
  for (const read of waiting) read()
  await tick
  await settle()
  assert.deepEqual(types(), ['balance.low', 'balance.low'])
})

test('an out-of-credits alert closes once the funds are over the threshold, even under the top-up target', async () => {
  const key = outOfCreditsSetup({ topupTargetUsdc: 5000 * USD })
  balance = null
  alerts.outOfCredits(key)
  await settle()
  balance = { available: '500.000000', wallet: '3900.000000', stale: false }
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.ok'])
  assert.deepEqual(store.listAlertIncidents(workspaceId()), [])
})

test('an out-of-credits alert that asked for nothing asks once when the wallet no longer holds enough', async () => {
  const key = outOfCreditsSetup()
  balance = { available: '0.000000', wallet: '4400.000000', stale: false }
  alerts.outOfCredits(key)
  await settle()
  balance = creditsWithEmptyWallet('30.000000')
  await alerts.tick()
  await alerts.tick()
  await settle()
  assert.deepEqual(topups(), ['0.000000', '70.050000'])
})

test('a top-up stays owed while no destination takes it', async () => {
  const key = outOfCreditsSetup({ repeatMinutes: 30 })
  balance = { available: '0.010000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  const [ops] = store.listAlertDestinations(workspaceId())
  store.updateAlertDestination(ops!.id, { enabled: false })
  now += 31 * 60_000
  balance = creditsWithEmptyWallet('0.010000')
  alerts.outOfCredits(key)
  await settle()
  assert.equal(sent.length, 1)
  assert.ok(store.getAlertIncident(workspaceId(), 'balance.empty:topup_owed'))

  // Turned off during the read.
  store.updateAlertDestination(ops!.id, { enabled: true })
  await alerts.stop()
  alerts = makeAlerts({ balance: async () => { store.updateAlertDestination(ops!.id, { enabled: false }); return { address: ADDRESS, ...balance! } } })
  await alerts.tick()
  await settle()
  assert.equal(sent.length, 1)
  assert.ok(store.getAlertIncident(workspaceId(), 'balance.empty:topup_owed'))
})

test('a setting that changes during the read counts for the top-up', async () => {
  const key = outOfCreditsSetup({ topupTargetUsdc: 5000 * USD })
  alerts = makeAlerts({
    balance: async () => {
      store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 100 * USD, topupTargetUsdc: 200 * USD, limitWarnPercent: null, repeatMinutes: null })
      return { address: ADDRESS, ...creditsWithEmptyWallet('0.000000') }
    },
  })
  alerts.outOfCredits(key)
  await settle()
  assert.deepEqual(topups(), ['200.000000'])
})

test('an out-of-credits alert sent once credits can pay again does not say requests are still refused', async () => {
  const key = outOfCreditsSetup()
  balance = { available: '0.010000', wallet: null, stale: false }
  alerts.outOfCredits(key)
  await settle()
  // Requests can pay again, but the funds are under the threshold, so the alert is still open.
  balance = creditsWithEmptyWallet('60.000000')
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), ['balance.empty', 'balance.empty'])
  const { title, message } = sent[1]!.event
  assert.match(title, /: credits ran out$/)
  assert.match(message, /^Requests were refused because the workspace wallet had too few credits to pay sellers\. Top up \$40\.05\./)
})

test('a stale or unread balance changes nothing', async () => {
  destination()
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = { ...creditsWithEmptyWallet('1.000000'), stale: true }
  await alerts.tick()
  balance = null
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])
})

test('nothing opens without a destination for it, so a destination added later still hears of it', async () => {
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  balance = creditsWithEmptyWallet('1.000000')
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
  balance = creditsWithEmptyWallet('1.000000')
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
  assert.equal(sent[1]!.event.data['funds_usd'], null, 'the wallet is still unread')
  assert.match(sent[1]!.event.message, /^\$25\.00 available again/)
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
  balance = creditsWithEmptyWallet('1.000000')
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
  balance = creditsWithEmptyWallet('1.000000')
  failures = 1
  await alerts.tick()
  await settle()
  balance = creditsWithEmptyWallet('60.000000')
  await alerts.tick()
  await waitForResends()
  assert.deepEqual(types(), ['balance.ok'], 'no low-credit alert, and no top-up asked for, after the recovery')

  // Low again; its recovery fails to go out, and credits drop again before the recovery's resend is due.
  balance = creditsWithEmptyWallet('1.000000')
  await alerts.tick()
  await settle()
  failures = 1
  balance = creditsWithEmptyWallet('60.000000')
  await alerts.tick()
  await settle()
  balance = creditsWithEmptyWallet('2.000000')
  await alerts.tick()
  await waitForResends()
  assert.deepEqual(types(), ['balance.ok', 'balance.low', 'balance.low'], 'no recovery after credits dropped again')
})

test('a recovery superseded by the next alert stays dropped after the incident closes again', async () => {
  alerts = makeAlerts({ retryDelaysMs: [30] })
  destination(['balance'])
  store.setAlertSettings(workspaceId(), { lowBalanceUsdc: 10 * USD, topupTargetUsdc: null, limitWarnPercent: null, repeatMinutes: null })
  const low = creditsWithEmptyWallet('1.000000')
  const topped = creditsWithEmptyWallet('60.000000')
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
  balance = creditsWithEmptyWallet('1.000000')
  await alerts.tick()
  await settle()
  failures = 1
  balance = creditsWithEmptyWallet('60.000000')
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
  balance = creditsWithEmptyWallet('1.000000')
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
  balance = creditsWithEmptyWallet('1.000000')
  await alerts.tick()
  await settle()
  assert.deepEqual(types(), [])
  const result = await alerts.sendTest(off)
  assert.deepEqual(result, { ok: true, error: null })
  assert.deepEqual(types(), ['test'])
})
