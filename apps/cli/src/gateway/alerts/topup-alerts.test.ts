// Credits alerts that ask for money: which balance the amount comes from, what paying it does, and
// which alerts a restart keeps. Threshold $100, target $5,000, $0.30 per request, repeats off,
// a sweep fee of $0.05 and a sweep minimum of $1.05, unless a test says otherwise.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { decimalToUsdc, usdcToDecimalString } from '../money.js'
import { GatewayStore, type AlertDestinationRecord, type ApiKeyRecord } from '../store.js'
import { GatewayAlerts, type AlertWalletBalance } from './engine.js'
import type { AlertEvent } from './events.js'

const USD = 1_000_000
const MIN = 60_000
const WALLET = `0x${'11'.repeat(20)}`
const OTHER = `0x${'22'.repeat(20)}`
const SWEEP = { fee: '0.050000', minimum: '1.050000' }

type Options = ConstructorParameters<typeof GatewayAlerts>[0]

let dir: string
let store: GatewayStore
let now: number
let alerts: GatewayAlerts
let extra: Partial<Options>
let key: ApiKeyRecord
/** What the buyer answers to a fresh read. */
let balance: AlertWalletBalance | null
/** The deposit address as the separate lookup gives it. */
let looked: string | null
let balanceReads: number
/** Destination labels whose receiver is down, and every attempt with its outcome. */
let down: Set<string>
let attempts: Array<{ to: string; ok: boolean; event: AlertEvent }>
let hang: Promise<void> | null

const workspaceId = () => store.defaultWorkspace().id
const received = (to = 'Ops') => attempts.filter((attempt) => attempt.ok && attempt.to === to).map(({ event }) => event)
const summary = (events: AlertEvent[]) => events.map((event) => `${event.type} ${event.data['suggested_topup_usd'] ?? '-'}`)
const usdc = (value: number) => usdcToDecimalString(Math.round(value * USD))

function makeAlerts(): GatewayAlerts {
  return new GatewayAlerts({
    store,
    transport: {
      async send(destination, event) {
        if (hang) await hang
        const ok = !down.has(destination.label)
        attempts.push({ to: destination.label, ok, event: structuredClone(event) })
        if (!ok) throw new Error('receiver down')
      },
      emailConfigured: () => false,
    },
    balance: async () => { balanceReads += 1; return balance },
    walletAddress: async () => looked,
    spendFeedState: () => 'reporting',
    emptyRecoveryUsdc: 0.3 * USD,
    now: () => now,
    balanceIntervalMs: 0,
    // Long enough that only a restart resends within a test.
    retryDelaysMs: [30 * MIN, 30 * MIN, 30 * MIN],
    ...extra,
  })
}

function destination(label = 'Ops'): AlertDestinationRecord {
  return store.createAlertDestination({ workspaceId: workspaceId(), kind: 'webhook', label, target: `https://hooks.example.test/${label}`, secret: 'whsec_test', events: ['balance'], enabled: true })
}

function settings(low: number | null, target: number | null, repeat: number | null = null): void {
  store.setAlertSettings(workspaceId(), {
    lowBalanceUsdc: low === null ? null : Math.round(low * USD), topupTargetUsdc: target === null ? null : Math.round(target * USD),
    limitWarnPercent: null, repeatMinutes: repeat,
  })
}

/** Credits and wallet as the buyer reads them now, with the address and sweep terms it reports beside them. */
function reads(available: number, wallet: number | null, more: Partial<AlertWalletBalance> = {}): void {
  balance = { available: usdc(available), wallet: wallet === null ? null : usdc(wallet), stale: false, address: WALLET, sweep: SWEEP, ...more }
}

/** Lets fire-and-forget deliveries finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function check(minutes = 2): Promise<void> {
  now += minutes * MIN
  await alerts.tick()
  await settle()
}

async function refuse(): Promise<void> {
  alerts.outOfCredits(key)
  await settle()
}

/** A new gateway on the same database; `crash` leaves the old one without its orderly stop. */
async function restart({ crash = false } = {}): Promise<void> {
  if (!crash) await alerts.stop()
  store.close()
  store = new GatewayStore(dir, () => now)
  alerts = makeAlerts()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'antseed-topup-alerts-'))
  now = Date.UTC(2026, 10, 10, 12)
  store = new GatewayStore(dir, () => now)
  extra = {}
  attempts = []
  down = new Set()
  hang = null
  looked = WALLET
  balance = null
  balanceReads = 0
  alerts = makeAlerts()
  destination()
  settings(100, 5000)
  key = store.createKey({ label: 'App', limits: { daily: null, monthly: null, total: null }, expiresAt: null }).key
})

afterEach(async () => {
  await alerts.stop()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

// 1. A fresh buyer balance.

test('an amount never comes from an expired balance: $5,000 already in the wallet is not asked for again', async () => {
  const old: AlertWalletBalance = { available: '0.010000', wallet: '0.000000', stale: false, address: WALLET, sweep: SWEEP }
  let unread = true
  extra = {
    // The buyer answers from its cache, unmarked, unless it is asked for the balance now.
    balance: async (_identity, options) => unread ? null : options?.now ? { ...old, wallet: '5000.000000' } : old,
  }
  await restart()
  await refuse()
  unread = false
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -'])
})

test('a low-credits alert and a refused request ask for a fresh read too', async () => {
  const asked: Array<boolean | undefined> = []
  extra = { balance: async (_identity, options) => { asked.push(options?.now); return balance } }
  await restart()
  reads(5, 0)
  await check()
  await refuse()
  assert.deepEqual(asked, [true, true])
})

test('a fresh read that shows no shortfall asks for nothing; the normal recovery follows', async () => {
  await refuse()
  reads(0.01, 5000)
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -'])
  reads(5000, 0)
  await check()
  assert.deepEqual(received().map(({ type }) => type), ['balance.empty', 'balance.ok'])
})

// 2. The matching deposit address.

test('the follow-up waits for the deposit address, and a missing one does not use it up', async () => {
  looked = null
  await refuse()
  reads(0.01, 0, { address: null })
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -'], 'an amount nobody can send is not a follow-up')
  reads(0.01, 0)
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -', 'balance.empty 5000.040000'])
  assert.equal(received()[1]!.data['wallet_address'], WALLET)
})

test('a refusal with the balance read but no address alerts at once, and once more when the address is known', async () => {
  looked = null
  reads(0.01, 0, { address: null })
  await refuse()
  assert.equal(received().length, 1)
  reads(0.01, 0)
  await check()
  await check()
  assert.equal(received().length, 2)
  assert.equal(received()[1]!.data['wallet_address'], WALLET)
  assert.equal(received()[1]!.data['suggested_topup_usd'], '5000.040000')
})

test('the address is the one of the wallet that was measured', async () => {
  looked = OTHER
  reads(5, 0)
  await check()
  assert.equal(received()[0]!.data['wallet_address'], WALLET)
})

test('without a threshold and a target nothing mentions an amount, and no follow-up is sent', async () => {
  settings(null, null)
  await refuse()
  reads(0.01, 0)
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -'])
  assert.doesNotMatch(received()[0]!.message, /how much|top up|\$/i)
})

test('with a target, the first message says the amount is not known and that funds can still be added; the second has both', async () => {
  await refuse()
  reads(0.01, 0)
  await check()
  const [first, second] = received()
  assert.match(first!.message, /can't say how much to add/)
  assert.match(first!.message, /still add funds/)
  assert.doesNotMatch(first!.message, /\$/)
  assert.match(second!.message, /\$0\.01/, 'the balance it counted')
  assert.match(second!.message, /Top up \$5000\.04 to reach \$5000\.00/)
})

// 3. Delivery survives a restart.

test('a follow-up whose first delivery failed arrives after a restart, with the same id', async () => {
  await refuse()
  reads(0.01, 0)
  down.add('Ops')
  await check()
  const failed = attempts.at(-1)!
  assert.equal(failed.ok, false)
  await restart()
  down.clear()
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -', 'balance.empty 5000.040000'])
  assert.equal(received()[1]!.id, failed.event.id)
  assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [], 'nothing left once delivered')
})

test('the same after a crash, without an orderly stop', async () => {
  await refuse()
  reads(0.01, 0)
  down.add('Ops')
  await check()
  const failed = attempts.at(-1)!
  const crashed = alerts
  await restart({ crash: true })
  down.clear()
  await check()
  assert.equal(received()[1]!.id, failed.event.id)
  await crashed.stop()
})

test('an alert still being sent when the gateway stops is kept', async () => {
  let release = () => {}
  hang = new Promise((resolve) => { release = resolve })
  await refuse()
  await alerts.stop()
  down.add('Ops')
  release()
  await settle()
  hang = null
  const first = attempts.at(-1)!
  assert.equal(first.ok, false)
  down.clear()
  await restart()
  await check()
  assert.deepEqual(received().map(({ id }) => id), [first.event.id])
})

test('only the destination that missed it gets it after a restart', async () => {
  destination('Pager')
  await refuse()
  reads(0.01, 0)
  down.add('Pager')
  await check()
  await restart()
  down.clear()
  await check()
  await check()
  assert.deepEqual(summary(received('Ops')), ['balance.empty -', 'balance.empty 5000.040000'])
  assert.deepEqual(summary(received('Pager')), ['balance.empty -', 'balance.empty 5000.040000'])
  assert.equal(received('Pager')[1]!.id, received('Ops')[1]!.id)
})

test('money that arrived during the restart is not asked for again: same id, the amount of now', async () => {
  await refuse()
  reads(0.01, 0)
  down.add('Ops')
  await check()
  const failed = attempts.at(-1)!
  await restart()
  down.clear()
  balance = null
  await check()
  assert.equal(received().length, 1, 'the old amount waits for a reading')
  reads(0.01, 4000)
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -', 'balance.empty 1000.040000'])
  assert.equal(received()[1]!.id, failed.event.id)
})

test('a low-credits alert is resumed the same way', async () => {
  reads(60, 0)
  down.add('Ops')
  await check()
  const failed = attempts.at(-1)!
  await restart()
  down.clear()
  reads(60, 30)
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.low 4910.050000'])
  assert.equal(received()[0]!.id, failed.event.id)
})

test('a shortage that ended during the restart sends no old alert', async () => {
  await refuse()
  reads(0.01, 0)
  down.add('Ops')
  await check()
  await restart()
  down.clear()
  reads(5000, 0)
  await check()
  await check()
  assert.deepEqual(received().map(({ type }) => type), ['balance.empty', 'balance.ok'])
  assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [])
})

test('a first refusal alert that failed arrives after a restart although the balance is still unread, and the amount follows', async () => {
  down.add('Ops')
  await refuse()
  const failed = attempts.at(-1)!
  await restart()
  down.clear()
  await check()
  assert.deepEqual(received().map(({ id }) => id), [failed.event.id])
  reads(0.01, 0)
  await check()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -', 'balance.empty 5000.040000'])
  assert.notEqual(received()[1]!.id, failed.event.id, 'a new instruction has a new id')
})

test('a recovery that failed arrives after a restart, once', async () => {
  await refuse()
  reads(5000, 0)
  down.add('Ops')
  await check()
  const failed = attempts.at(-1)!
  assert.equal(failed.event.type, 'balance.ok')
  await restart()
  down.clear()
  await check()
  await check()
  assert.deepEqual(received().map(({ type }) => type), ['balance.empty', 'balance.ok'])
  assert.equal(received()[1]!.id, failed.event.id)
})

test('a destination turned off or removed during the restart gets nothing, and nothing stays pending', async () => {
  const pager = destination('Pager')
  down.add('Ops').add('Pager')
  await refuse()
  await restart()
  down.clear()
  store.updateAlertDestination(pager.id, { enabled: false })
  store.deleteAlertDestination(store.listAlertDestinations(workspaceId()).find(({ label }) => label === 'Ops')!.id)
  destination('Third')
  await check()
  assert.deepEqual(attempts.filter(({ ok }) => ok), [])
  assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [])
})

test('a destination turned off and on again before the next check does not get the old alert either', async () => {
  extra = { retryDelaysMs: [30, 30, 30] }
  await restart()
  const ops = store.listAlertDestinations(workspaceId())[0]!
  destination('Pager')
  down.add('Ops').add('Pager')
  await refuse()
  store.updateAlertDestination(ops.id, { enabled: false })
  store.updateAlertDestination(ops.id, { enabled: true })
  down.clear()
  await new Promise((resolve) => setTimeout(resolve, 80))
  await settle()
  assert.deepEqual(received(), [])
  assert.deepEqual(summary(received('Pager')), ['balance.empty -'], 'the other one still gets its retry')
  assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [])
})

test('editing a destination that still takes credits alerts keeps its retry', async () => {
  const ops = store.listAlertDestinations(workspaceId())[0]!
  down.add('Ops')
  await refuse()
  store.updateAlertDestination(ops.id, { events: ['balance', 'limits'] })
  await restart()
  down.clear()
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -'])
})

test('refused requests read no balance while no destination takes credits alerts; one added later is alerted at once', async () => {
  const ops = store.listAlertDestinations(workspaceId())[0]!
  settings(100, 5000, 60)
  reads(0.01, 0)
  store.updateAlertDestination(ops.id, { events: ['limits'] })
  for (let i = 0; i < 5; i += 1) await refuse()
  store.updateAlertDestination(ops.id, { events: ['balance'], enabled: false })
  for (let i = 0; i < 5; i += 1) await refuse()
  assert.equal(balanceReads, 0)
  store.updateAlertDestination(ops.id, { enabled: true })
  await refuse()
  assert.deepEqual(summary(received()), ['balance.empty 5000.040000'])
  assert.equal(balanceReads, 1)

  // The same with the alert open and its reminder due.
  store.updateAlertDestination(ops.id, { enabled: false })
  now += 61 * MIN
  for (let i = 0; i < 5; i += 1) await refuse()
  assert.equal(balanceReads, 1)
})

/** Lets no delivery be saved until the returned function is called. */
function savingFails(): () => void {
  store.database.exec("CREATE TRIGGER no_save BEFORE INSERT ON alert_pending_deliveries BEGIN SELECT RAISE(ABORT, 'disk full'); END")
  return () => store.database.exec('DROP TRIGGER no_save')
}

test('an alert without an amount that could not be saved still gets its retry', async () => {
  extra = { retryDelaysMs: [30, 30, 30] }
  await restart()
  savingFails()
  down.add('Ops')
  await refuse()
  down.clear()
  await new Promise((resolve) => setTimeout(resolve, 80))
  await settle()
  assert.deepEqual(summary(received()), ['balance.empty -'])
  assert.equal(new Set(attempts.map(({ event }) => event.id)).size, 1)
})

test('an alert with an amount that could not be saved still gets its retry, with the amount of that moment', async () => {
  extra = { retryDelaysMs: [30, 30, 30] }
  await restart()
  reads(0.01, 0)
  const savingWorks = savingFails()
  down.add('Ops')
  await refuse()
  savingWorks()
  down.clear()
  reads(0.01, 1000)
  await new Promise((resolve) => setTimeout(resolve, 80))
  await settle()
  assert.deepEqual(summary(received()), ['balance.empty 4000.040000'])
  assert.equal(new Set(attempts.map(({ event }) => event.id)).size, 1)
  assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [])
})

const destinationChanges: Array<[string, Parameters<typeof store.updateAlertDestination>[1] | null]> = [
  ['turned off', { enabled: false }],
  ['unsubscribed from credits alerts', { events: ['limits'] }],
  ['deleted', null],
]
for (const [name, change] of destinationChanges) {
  for (const others of [false, true]) {
    for (const restarted of [true, false]) {
      test(`a destination ${name} after a failed delivery never gets the old alert${others ? '; another one still gets its retry' : ''}${restarted ? ', after a restart' : ''}`, async () => {
        const ops = store.listAlertDestinations(workspaceId())[0]!
        down.add('Ops')
        if (others) { destination('Pager'); down.add('Pager') }
        reads(0.01, 0)
        await refuse()
        const old = attempts[0]!.event.id
        if (change) store.updateAlertDestination(ops.id, change)
        else store.deleteAlertDestination(ops.id)
        if (restarted) await restart()
        down.clear()
        await check(31)
        if (!restarted) { await alerts.stop(); await restart(); await check() }
        assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [])
        assert.deepEqual(received('Pager').map(({ id }) => id), others ? [old] : [])
        if (change) store.updateAlertDestination(ops.id, { enabled: true, events: ['balance'] })
        await check()
        await check()
        assert.deepEqual(received().filter(({ id }) => id === old), [])
      })
    }
  }
}

test('restarts do not add attempts: one send and three retries, then it is given up', async () => {
  down.add('Ops')
  await refuse()
  for (let i = 0; i < 6; i += 1) {
    await restart()
    await check()
  }
  assert.equal(attempts.length, 4)
  assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [])
})

test('a reminder after a restart replaces the alert that was still waiting', async () => {
  settings(100, 5000, 60)
  await refuse()
  reads(0.01, 0)
  down.add('Ops')
  await check()
  await restart()
  down.clear()
  await check(61)
  await check()
  assert.deepEqual(summary(received()), ['balance.empty -', 'balance.empty 5000.040000'])
  assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [])
})

// 4. The buyer's active sweep minimum and fee.

test('the amount covers the fee and is never under what a sweep needs', async () => {
  const cases: Array<[low: number | null, target: number | null, credits: number, wallet: number, fee: number, minimum: number, expected: string]> = [
    [100, 5000, 60, 0, 0.05, 1.05, '4940.050000'],
    // The contract's minimum raised to $2: $1.05 would stay in the wallet.
    [1, null, 0, 0, 0.05, 2.05, '2.050000'],
    // $0.50 is waiting in the wallet: $0.55 more makes a sweep.
    [1, null, 0.01, 0.5, 0.05, 1.05, '0.550000'],
    [null, 5000, 0.01, 0, 0.2, 1.2, '5000.190000'],
    [1, null, 0, 0, 0, 0, '1.000000'],
  ]
  for (const [low, target, credits, wallet, fee, minimum, expected] of cases) {
    settings(low, target)
    attempts = []
    reads(credits, wallet, { sweep: { fee: usdc(fee), minimum: usdc(minimum) } })
    await refuse()
    assert.equal(received()[0]!.data['suggested_topup_usd'], expected)
    store.closeAlertIncident(workspaceId(), 'balance.empty')
  }
})

test('paying exactly what the alert asks, in the data or the message, ends the shortage', async () => {
  // A small fixed generator, so a failure can be repeated.
  let seed = 7
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647 }
  const amount = (max: number) => Math.floor(random() * max * USD)
  for (let i = 0; i < 300; i += 1) {
    const fee = amount(0.3)
    const minimum = USD + amount(3) + fee
    const low = Math.max(300_000, amount(20))
    const target = random() < 0.5 ? null : low + amount(50)
    settings(low / USD, target === null ? null : target / USD)
    const credits = Math.min(low - 1, amount(random() < 0.5 ? 0.3 : 20))
    const wallet = Math.min(low - 1 - credits, amount(2))
    const terms = { sweep: { fee: usdcToDecimalString(fee), minimum: usdcToDecimalString(minimum) } }
    attempts = []
    reads(credits / USD, wallet / USD, terms)
    await check()
    const alert = received().at(-1)
    assert.equal(alert?.type, 'balance.low', `case ${i}`)
    const said = Number(/Top up \$(\d+\.\d\d)/.exec(alert!.message)![1])
    for (const paid of [decimalToUsdc(alert!.data['suggested_topup_usd'] as string)!, Math.round(said * USD)]) {
      const inWallet = wallet + paid
      assert.ok(inWallet >= minimum, `case ${i}: ${inWallet} is not swept, ${minimum} is needed`)
      assert.ok(credits + inWallet - fee >= low, `case ${i}: still low after paying ${paid}`)
    }
    reads(credits / USD + (wallet + decimalToUsdc(alert!.data['suggested_topup_usd'] as string)! - fee) / USD, 0, terms)
    await check()
    assert.equal(received().at(-1)?.type, 'balance.ok', `case ${i}`)
  }
})

test('an amount that fits under the credit limit is not rounded past it; what does not fit anyway is rounded', async () => {
  const cases: Array<[goal: number, credits: number, reserved: number, wallet: number, limit: number | null, fits: boolean, expected: string, said: string]> = [
    // $4.005 fits. $4.01 would leave the whole sweep waiting.
    [9.01, 5.005, 90.99, 0, 100, true, '4.055000', '$4.055'],
    // "Top up to" is the credit limit.
    [100, 60.001234, 0, 0, 100, true, '40.048766', '$40.048766'],
    [100, 60.001234, 0, 1.5, 100, true, '38.548766', '$38.548766'],
    // Room for half the limit or more: the buyer moves what fits, so the cent does no harm.
    [20, 0.004, 9.998, 0, 30, false, '20.050000', '$20.05'],
    // A cent more still fits.
    [9.01, 5.005, 90.98, 0, 100, true, '4.060000', '$4.06'],
    // More than the limit has room for: the rest waits in the wallet either way.
    [200, 60.001234, 0, 0, 100, false, '140.050000', '$140.05'],
    [9.01, 5.005, 90.99, 0, null, false, '4.060000', '$4.06'],
  ]
  for (const [goal, credits, reserved, wallet, limit, fits, expected, said] of cases) {
    settings(goal, null)
    attempts = []
    reads(credits, wallet, { reserved: usdc(reserved), creditLimit: limit === null ? null : usdc(limit) })
    await check()
    const { data, message } = received()[0]!
    assert.equal(data['suggested_topup_usd'], expected)
    assert.ok(message.includes(`Top up ${said},`), message)
    if (fits) {
      // The buyer's own rule: what is swept, less the fee, must fit beside the credits and what is reserved.
      const swept = decimalToUsdc(usdc(wallet))! + decimalToUsdc(expected)! - 0.05 * USD
      assert.ok(swept + Math.round((credits + reserved) * USD) <= limit! * USD, `${expected} does not fit`)
      assert.ok(swept + Math.round(credits * USD) >= goal * USD, `${expected} is too little`)
    }
    store.closeAlertIncident(workspaceId(), 'balance.low')
  }
})

for (const [name, open] of [['out of credits', refuse], ['low credits', check]] as const) {
  test(`${name} with an older buyer, which reports no sweep terms: no amount and why, then one alert with it once the buyer is updated`, async () => {
    reads(0.01, 0, { sweep: undefined })
    await open()
    await check()
    assert.equal(received().length, 1)
    const { data, message } = received()[0]!
    assert.equal(data['suggested_topup_usd'], null)
    assert.equal(data['funds_usd'], '0.010000')
    assert.match(message, /buyer needs an update before alerts can say how much to add\. You can still add funds\./)
    assert.doesNotMatch(message, /Top up|right now/)
    reads(0.01, 0)
    await check()
    await check()
    assert.deepEqual(summary(received()).slice(1), [`${received()[0]!.type} 5000.040000`])
  })

  test(`${name} with the sweep terms unread: the balance without an amount, then one alert with it`, async () => {
    reads(0.01, 0, { sweep: null })
    await open()
    await check()
    assert.equal(received().length, 1)
    const { data, message } = received()[0]!
    assert.equal(data['suggested_topup_usd'], null)
    assert.equal(data['funds_usd'], '0.010000')
    assert.doesNotMatch(message, /Top up/)
    assert.match(message, /can't say how much to add/)
    assert.doesNotMatch(message, /update/)
    reads(0.01, 0)
    await check()
    await check()
    assert.deepEqual(summary(received()).slice(1), [`${received()[0]!.type} 5000.040000`])
  })
}

test('a low-credits alert without a deposit address is followed by one with it', async () => {
  looked = null
  reads(60, 0, { address: null })
  await check()
  await check()
  assert.equal(received().length, 1)
  reads(60, 0)
  await check()
  await check()
  assert.equal(received().length, 2)
  assert.equal(received()[1]!.data['wallet_address'], WALLET)
})

test('funds over the goal ask for $0, whatever the sweep terms', async () => {
  settings(null, 50)
  reads(0.01, 60, { sweep: null })
  await refuse()
  assert.equal(received()[0]!.data['suggested_topup_usd'], '0.000000')
})

// 5. One read for a due reminder.

test('requests refused together share one balance read, for the first alert and for a due reminder', async () => {
  settings(100, 5000, 60)
  reads(0.01, 0)
  for (let i = 0; i < 20; i += 1) alerts.outOfCredits(key)
  await settle()
  assert.equal(balanceReads, 1)
  assert.equal(received().length, 1)
  now += 61 * MIN
  for (let i = 0; i < 20; i += 1) alerts.outOfCredits(key)
  await settle()
  assert.equal(balanceReads, 2)
  assert.equal(received().length, 2)
})

test('a read that fails does not block the next refusal', async () => {
  let reading = 0
  extra = { balance: async () => { reading += 1; throw new Error('buyer down') }, walletAddress: async () => { throw new Error('buyer down') } }
  settings(100, 5000, 60)
  await restart()
  await refuse()
  now += 61 * MIN
  await refuse()
  assert.equal(reading, 2)
  assert.equal(received().length, 2)
})

test('a refusal during a regular check: the check follows up on out of credits instead of opening low credits', async () => {
  let answer!: (value: AlertWalletBalance) => void
  const slow = new Promise<AlertWalletBalance>((resolve) => { answer = resolve })
  let first = true
  extra = { balance: () => { const read = first ? slow : Promise.resolve(null); first = false; return read } }
  await restart()
  const checking = alerts.tick()
  await settle()
  await refuse()
  answer({ available: '0.010000', wallet: '0.000000', stale: false, address: WALLET, sweep: SWEEP })
  await checking
  await settle()
  assert.deepEqual(summary(received()), ['balance.empty -', 'balance.empty 5000.040000'])
})

test('a retry never asks for money that has arrived since: it waits for a fresh balance and keeps its id', async () => {
  extra = { retryDelaysMs: [5, 5, 5], balanceIntervalMs: 2 * MIN }
  await restart()
  reads(5000, 0)
  await check()
  down.add('Ops')
  reads(0.01, 0)
  await refuse()
  assert.deepEqual(attempts.map(({ event }) => event.data['suggested_topup_usd']), ['5000.040000'])
  down.clear()
  reads(0.01, 5000)
  await new Promise((resolve) => setTimeout(resolve, 40))
  await settle()
  assert.equal(attempts.length, 1, 'the $5,000 is in the wallet')
  assert.equal(balanceReads, 3, 'the retry reads again, without waiting for the next regular read')
  reads(0.01, 1000)
  await check()
  assert.deepEqual(summary(received()), ['balance.empty 4000.040000'])
  assert.equal(received()[0]!.id, attempts[0]!.event.id)
})

test('a recovery with the funds between the threshold and the target is resent, in the same run and after a restart', async () => {
  for (const retry of [5, 30 * MIN]) {
    extra = { retryDelaysMs: [retry, retry, retry] }
    await restart()
    attempts = []
    reads(50, 0)
    await check()
    down.add('Ops')
    reads(150, 0)
    await check()
    down.clear()
    if (retry === 5) await new Promise((resolve) => setTimeout(resolve, 40))
    else { await restart(); await check() }
    await settle()
    assert.deepEqual(summary(received()), ['balance.low 4950.050000', 'balance.ok 4850.050000'])
    assert.equal(attempts.length, 3)
    assert.equal(attempts[1]!.event.id, attempts[2]!.event.id)
    assert.deepEqual(store.listPendingAlertDeliveries(workspaceId()), [])
  }
})

test('an alert nobody can pay, for want of a deposit address, is resent as it is', async () => {
  extra = { retryDelaysMs: [5, 5, 5] }
  await restart()
  looked = null
  down.add('Ops')
  reads(0.01, 0, { address: null })
  await refuse()
  down.clear()
  await new Promise((resolve) => setTimeout(resolve, 40))
  await settle()
  assert.deepEqual(summary(received()), ['balance.empty 5000.040000'])
  assert.equal(received()[0]!.id, attempts[0]!.event.id)
  reads(0.01, 0)
  await check()
  assert.deepEqual(summary(received()), ['balance.empty 5000.040000', 'balance.empty 5000.040000'])
})
