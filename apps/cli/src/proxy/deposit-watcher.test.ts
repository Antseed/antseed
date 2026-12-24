import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadOrCreateIdentity } from '@antseed/node'
import type { SweepRequestPayload } from '@antseed/node'
import {
  DEPOSIT_WATCH_ACTIVE_TTL_MS,
  DepositWatcher,
  FundedTopupError,
  parseFundedTopup,
  type FundedTopup,
  type DepositWatchEvent,
  type DepositWatcherDeps,
  type DepositWatcherDepositsReader,
  type DepositWatcherRelayReader,
  type SweepDispatch,
  supersedesSweepReceipt,
} from './deposit-watcher.js'

const RELAY_ADDRESS = '0x' + '11'.repeat(20)
const USDC_ADDRESS = '0x' + '22'.repeat(20)
const FEE = 50_000n // $0.05

interface FakeChain {
  walletBalance: bigint
  depositsAvailable: bigint
  depositsReserved: bigint
  creditLimit: bigint
  authorizationUsed: boolean
  /** The transaction that used a payer's authorization, once one did; `fundingPaid: false` when it paid elsewhere. */
  fundingTransfer?: string
  fundingPaid?: boolean
}

function makeDepositsReader(chain: FakeChain): DepositWatcherDepositsReader {
  return {
    getUSDCBalance: async () => chain.walletBalance,
    getBuyerBalance: async () => ({ available: chain.depositsAvailable, reserved: chain.depositsReserved }),
    getBuyerCreditLimit: async () => chain.creditLimit,
  }
}

function makeRelayReader(chain: FakeChain): DepositWatcherRelayReader {
  return {
    fee: async () => FEE,
    verifyUsdcDomain: async () => true,
    getSweepConfirmation: async () => null,
    isAuthorizationUsed: async () => chain.authorizationUsed,
    findFundingTransfer: async () => chain.fundingTransfer ? { txHash: chain.fundingTransfer, paid: chain.fundingPaid !== false } : null,
  }
}

async function makeWatcher(
  chain: FakeChain,
  overrides: Partial<DepositWatcherDeps> = {},
): Promise<{ watcher: DepositWatcher; events: DepositWatchEvent[]; dispatched: SweepRequestPayload[]; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-deposit-watcher-'))
  const identity = await loadOrCreateIdentity(dir)
  const events: DepositWatchEvent[] = []
  const dispatched: SweepRequestPayload[] = []
  const watcher = new DepositWatcher({
    wallet: identity.wallet,
    address: identity.wallet.address,
    depositsClient: makeDepositsReader(chain),
    relayClient: makeRelayReader(chain),
    usdcAddress: USDC_ADDRESS,
    evmChainId: 8453,
    depositRelayAddress: RELAY_ADDRESS,
    dispatch: async (payload) => {
      dispatched.push(payload)
      // The relayer submits on-chain: the wallet drains and the deposit lands.
      chain.authorizationUsed = true
      chain.walletBalance = 0n
      return { offered: 1, accepted: true }
    },
    connectRelayers: async () => {},
    getReceipt: async () => null,
    onEvent: (event) => events.push(event),
    idleIntervalMs: null,
    ...overrides,
  })
  return { watcher, events, dispatched, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test('deposit watcher sweeps incoming USDC and reports received → sweeping → credited', async (t) => {
  const chain: FakeChain = {
    walletBalance: 5_000_000n, // 5 USDC waiting in the hot wallet
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'credited'))

  assert.deepEqual(events.map((e) => e.phase), ['received', 'sweeping', 'credited'])
  assert.equal(dispatched.length, 1)
  const payload = dispatched[0]!
  assert.equal(payload.amount, '5000000')
  assert.equal(payload.relayAddress, RELAY_ADDRESS)
  assert.equal(payload.evmChainId, 8453)
  assert.match(payload.sig3009, /^0x[0-9a-fA-F]+$/)
  // Credited amount is net of the fixed relay fee.
  const credited = events.find((e) => e.phase === 'credited')!
  assert.equal(credited.amountBaseUnits, (5_000_000n - FEE).toString())
  // Sequence numbers are monotonic so pollers can dedupe.
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3])
})

test('deposit watcher clamps the sweep to credit-limit headroom', async (t) => {
  const chain: FakeChain = {
    walletBalance: 10_000_000n, // 10 USDC in the wallet…
    depositsAvailable: 4_000_000n,
    depositsReserved: 0n,
    creditLimit: 8_000_000n, // …but only 4 USDC (half the limit) of headroom left
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'credited'))

  assert.equal(dispatched.length, 1)
  // headroom (4 USDC) + fee, leaving the rest in the wallet for later.
  assert.equal(dispatched[0]!.amount, (4_000_000n + FEE).toString())
})

test('deposit watcher waits for half the credit limit to free up before a clamped top-up', async (t) => {
  const chain: FakeChain = {
    walletBalance: 10_000_000n,
    depositsAvailable: 6_000_000n,
    depositsReserved: 0n,
    creditLimit: 8_000_000n, // 2 USDC of headroom: a sliver, not a top-up
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'deferred'))

  assert.equal(dispatched.length, 0)
  assert.equal(events.find((e) => e.phase === 'deferred')!.reason, 'credit-limit')
})

test('deposit watcher refills the headroom it has when reserved credits leave nothing to spend', async (t) => {
  const chain: FakeChain = {
    walletBalance: 10_000_000n,
    depositsAvailable: 0n, // nothing left to open a new session with…
    depositsReserved: 5_000_000n, // …because the rest is reserved in open channels
    creditLimit: 8_000_000n, // 3 USDC of headroom: below half the limit, but needed now
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'credited'))

  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0]!.amount, (3_000_000n + FEE).toString())
})

test('deposit watcher still waits for $1 of headroom when reserved credits leave nothing to spend', async (t) => {
  const chain: FakeChain = {
    walletBalance: 10_000_000n,
    depositsAvailable: 0n,
    depositsReserved: 49_990_000n,
    creditLimit: 50_000_000n, // $0.01 of headroom: a fee for nothing
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'deferred'))

  assert.equal(dispatched.length, 0)
  assert.equal(events.find((e) => e.phase === 'deferred')!.reason, 'credit-limit')
})

test('deposit watcher refills when available credits cannot cover the configured session reserve', async (t) => {
  const chain: FakeChain = {
    walletBalance: 10_000_000n,
    depositsAvailable: 1_500_000n, // $1.50: above $1, below the $2 this buyer reserves per session
    depositsReserved: 5_000_000n,
    creditLimit: 8_000_000n, // $1.50 of headroom, below half the limit
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain, { sessionReserveBaseUnits: 2_000_000n })
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'credited'))

  assert.equal(dispatched[0]!.amount, (1_500_000n + FEE).toString())
})

test('deposit watcher holds dust below the deposit floor on a funded account', async (t) => {
  const chain: FakeChain = {
    walletBalance: 500_000n, // $0.50 — would credit $0.45 after the fee
    depositsAvailable: 5_000_000n,
    depositsReserved: 0n,
    creditLimit: 50_000_000n,
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'deferred'))

  assert.equal(dispatched.length, 0)
  const deferred = events.find((e) => e.phase === 'deferred')!
  assert.equal(deferred.reason, 'below-minimum')
  assert.equal(deferred.minRequiredBaseUnits, (1_000_000n + FEE).toString())
})

test('deposit watcher defers when the deposits balance is at its credit limit', async (t) => {
  const chain: FakeChain = {
    walletBalance: 5_000_000n,
    depositsAvailable: 8_000_000n,
    depositsReserved: 0n,
    creditLimit: 8_000_000n,
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'deferred'))

  assert.equal(dispatched.length, 0)
  assert.deepEqual(events.map((e) => e.phase), ['received', 'deferred'])
  assert.equal(events.find((e) => e.phase === 'deferred')!.reason, 'credit-limit')
})

test('deposit watcher waits below the 1 USDC first-deposit floor', async (t) => {
  const chain: FakeChain = {
    walletBalance: 500_000n, // $0.50 — below the first-deposit minimum + fee
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'deferred'))

  assert.equal(dispatched.length, 0)
  assert.deepEqual(events.map((e) => e.phase), ['received', 'deferred'])
  const deferred = events.find((e) => e.phase === 'deferred')!
  assert.equal(deferred.reason, 'below-minimum')
  assert.equal(deferred.amountBaseUnits, '500000')
  // First deposit needs the 1 USDC floor plus the relay fee.
  assert.equal(deferred.minRequiredBaseUnits, (1_000_000n + FEE).toString())
})

test('deposit watcher reads the first-deposit floor from the contract and reports it once', async (t) => {
  const chain: FakeChain = {
    walletBalance: 1_000_000n, // exactly $1.00 — short of a $2 floor + fee
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain, {
    depositsClient: { ...makeDepositsReader(chain), getMinBuyerDeposit: async () => 2_000_000n },
  })
  t.after(async () => { watcher.stop(); await cleanup() })

  await watcher.sweepNow()
  await watcher.sweepNow() // the 60s retry must not repeat an unchanged deferral

  assert.equal(dispatched.length, 0)
  const deferred = events.filter((e) => e.phase === 'deferred')
  assert.equal(deferred.length, 1)
  assert.equal(deferred[0]!.minRequiredBaseUnits, (2_000_000n + FEE).toString())
})

test('deposit watcher fails fast when no relayer accepts, and reports the error', async (t) => {
  const chain: FakeChain = {
    walletBalance: 5_000_000n,
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  const { watcher, events, cleanup } = await makeWatcher(chain, {
    dispatch: async () => ({ offered: 2, accepted: false }),
  })
  t.after(async () => { watcher.stop(); await cleanup() })

  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'error'))

  const error = events.find((e) => e.phase === 'error')!
  assert.match(error.error ?? '', /No deposit relayer accepted/)
})

test('deposit watcher gives up on a sweep at once when the relayer that took it reports it could not submit it', async (t) => {
  const chain: FakeChain = {
    walletBalance: 5_000_000n,
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  const { watcher, events, cleanup } = await makeWatcher(chain, {
    dispatch: async () => ({ offered: 1, accepted: true }),
    getReceipt: async (authNonce) => ({ version: 1, authNonce, status: 'rejected', reason: 'submission failed' }),
  })
  t.after(async () => { watcher.stop(); await cleanup() })

  const started = Date.now()
  watcher.promote()
  await waitFor(() => events.some((e) => e.phase === 'error'))

  assert.ok(Date.now() - started < 5_000, 'did not wait out the confirmation window')
  assert.match(events.find((e) => e.phase === 'error')!.error ?? '', /could not submit/)
  assert.equal(chain.walletBalance, 5_000_000n)
})

test('a late refusal from another relayer does not replace the accepting relayer\'s receipt', () => {
  const nonce = '0x' + 'aa'.repeat(32)
  const submitted = { peerId: 'b', payload: { version: 1 as const, authNonce: nonce, status: 'submitted' as const } }
  const lateRefusal = { peerId: 'a', payload: { version: 1 as const, authNonce: nonce, status: 'rejected' as const, reason: 'simulation failed' } }
  const ownFailure = { peerId: 'b', payload: { version: 1 as const, authNonce: nonce, status: 'rejected' as const, reason: 'submission failed' } }
  assert.equal(supersedesSweepReceipt(null, submitted), true)
  assert.equal(supersedesSweepReceipt(submitted, lateRefusal), false)
  assert.equal(supersedesSweepReceipt(submitted, ownFailure), true)
  assert.equal(supersedesSweepReceipt(lateRefusal, submitted), true)
  // Another sweep's receipt always replaces it.
  assert.equal(supersedesSweepReceipt(submitted, { ...lateRefusal, payload: { ...lateRefusal.payload, authNonce: '0x' + 'bb'.repeat(32) } }), true)
})

test('deposit watcher status exposes mode transitions and the last event', async (t) => {
  const chain: FakeChain = {
    walletBalance: 0n,
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  const { watcher, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  assert.equal(watcher.status().mode, 'off')
  watcher.promote()
  assert.equal(watcher.status().mode, 'active')
  watcher.demote()
  assert.equal(watcher.status().mode, 'background')
  watcher.startIdle()
  assert.equal(watcher.status().mode, 'idle')
  watcher.stop()
  assert.equal(watcher.status().mode, 'off')
  assert.equal(watcher.status().address.length, 42)
})

test('a gateway active watch lapses to background without a heartbeat, and a heartbeat keeps it active', async (t) => {
  const chain: FakeChain = {
    walletBalance: 0n,
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  // The identity is created before the clock is faked (key derivation is async I/O).
  const { watcher, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })

  watcher.promote(DEPOSIT_WATCH_ACTIVE_TTL_MS)
  t.mock.timers.tick(DEPOSIT_WATCH_ACTIVE_TTL_MS - 1)
  assert.equal(watcher.status().mode, 'active')
  // A console heartbeat every ~60 s re-arms the window.
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(60_000)
    watcher.promote(DEPOSIT_WATCH_ACTIVE_TTL_MS)
  }
  t.mock.timers.tick(DEPOSIT_WATCH_ACTIVE_TTL_MS - 1)
  assert.equal(watcher.status().mode, 'active')
  t.mock.timers.tick(1)
  assert.equal(watcher.status().mode, 'background')

  // Without a TTL (desktop, `antseed deposit`) active never lapses.
  watcher.promote()
  t.mock.timers.tick(DEPOSIT_WATCH_ACTIVE_TTL_MS * 3)
  assert.equal(watcher.status().mode, 'active')
})

test('a gateway heartbeat and a desktop hold keep each other\'s active watch alive', async (t) => {
  const chain: FakeChain = {
    walletBalance: 0n,
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  const { watcher, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 })

  // The desktop's indefinite hold outlives a console heartbeat's TTL.
  watcher.promote()
  watcher.promote(DEPOSIT_WATCH_ACTIVE_TTL_MS)
  t.mock.timers.tick(DEPOSIT_WATCH_ACTIVE_TTL_MS * 2)
  assert.equal(watcher.status().mode, 'active')

  // The desktop closing its flow does not end the console's watch...
  watcher.promote(DEPOSIT_WATCH_ACTIVE_TTL_MS)
  watcher.demote()
  assert.equal(watcher.status().mode, 'active')
  // ...which lapses once its heartbeats stop.
  t.mock.timers.tick(DEPOSIT_WATCH_ACTIVE_TTL_MS)
  assert.equal(watcher.status().mode, 'background')
})

const PAYER = '0x' + '33'.repeat(20)
const FUNDING_TX = '0x' + 'cd'.repeat(32)

function makeFunding(value: bigint, validForSecs = 300): FundedTopup {
  const now = Math.floor(Date.now() / 1000)
  return { from: PAYER, value, validAfter: now - 5, validBefore: now + validForSecs, nonce: '0x' + '44'.repeat(32), signature: '0x' + '55'.repeat(65) }
}

test('funded sweep: offers the payer\'s transfer with a sweep of the same amount and settles at the transfer', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const { watcher, events, dispatched, cleanup } = await makeWatcher(chain, {
    dispatch: async (payload) => {
      dispatched.push(payload)
      chain.authorizationUsed = true
      chain.fundingTransfer = FUNDING_TX
      return { offered: 1, accepted: true, submitted: true }
    },
  })
  t.after(async () => { watcher.stop(); await cleanup() })

  const result = await watcher.fundedSweep(makeFunding(5_000_000n))
  assert.deepEqual(result, { fundingTxHash: FUNDING_TX })
  assert.equal(dispatched.length, 1)
  const payload = dispatched[0]!
  assert.equal(payload.amount, '5000000')
  assert.equal(payload.from, watcher.address)
  assert.deepEqual(payload.funding, {
    from: PAYER, value: '5000000', validAfter: makeFunding(0n).validAfter, validBefore: makeFunding(0n).validBefore,
    nonce: '0x' + '44'.repeat(32), signature: '0x' + '55'.repeat(65),
  })
  // The sweep confirms in the background and is reported like any other.
  await waitFor(() => events.some((e) => e.phase === 'credited'))
  assert.equal(events.find((e) => e.phase === 'credited')!.amountBaseUnits, (5_000_000n - FEE).toString())
})

test('funded sweep: a relayer\'s report of a transfer is not proof; only the transfer on-chain is', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const { watcher, cleanup } = await makeWatcher(chain, {
    // The relayer names a transaction, but no USDC moved.
    dispatch: async () => ({ offered: 1, accepted: true, submitted: true }),
    getReceipt: async (authNonce) => ({ version: 1, authNonce, status: 'funded', fundingTxHash: FUNDING_TX }),
    fundingConfirmTimeoutMs: 50,
  })
  t.after(async () => { watcher.stop(); await cleanup() })

  await assert.rejects(watcher.fundedSweep(makeFunding(5_000_000n)), (err: unknown) => err instanceof FundedTopupError && err.code === 'pending')

  // The payer's authorization used by a transaction the chain shows did not pay this wallet (a cancellation, say).
  const other = { ...makeFunding(5_000_000n), nonce: '0x' + '45'.repeat(32) }
  const { watcher: second, cleanup: cleanupSecond } = await makeWatcher(chain, {
    dispatch: async () => {
      chain.authorizationUsed = true
      chain.fundingTransfer = '0x' + 'ee'.repeat(32)
      chain.fundingPaid = false
      return { offered: 1, accepted: true, submitted: true }
    },
    fundingConfirmTimeoutMs: 50,
  })
  t.after(async () => { second.stop(); await cleanupSecond() })
  chain.authorizationUsed = false
  await assert.rejects(second.fundedSweep(other), (err: unknown) => err instanceof FundedTopupError && err.code === 'used')
})

test('funded sweep: a transfer a relayer started but that has not landed is pending, and the same payment answers how it went', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const { watcher, dispatched, cleanup } = await makeWatcher(chain, {
    dispatch: async (payload) => { dispatched.push(payload); return { offered: 1, accepted: true, submitted: true } },
    fundingConfirmTimeoutMs: 50,
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  const funding = makeFunding(5_000_000n)

  await assert.rejects(watcher.fundedSweep(funding), (err: unknown) =>
    err instanceof FundedTopupError && err.code === 'pending' && err.details.validBefore === funding.validBefore)
  assert.equal(watcher.status().sweepInFlight, false)
  // Auto-sweep is off here: the watch is kept on, so a late landing is swept.
  assert.notEqual(watcher.mode, 'off')

  // Asked again while it can still land: still pending, and not offered a second time.
  await assert.rejects(watcher.fundedSweep(funding), (err: unknown) => err instanceof FundedTopupError && err.code === 'pending')
  assert.equal(dispatched.length, 1)

  // It lands late: the same payment now reads as settled, from the chain.
  chain.authorizationUsed = true
  chain.fundingTransfer = FUNDING_TX
  assert.deepEqual(await watcher.fundedSweep(funding), { fundingTxHash: FUNDING_TX })
  assert.equal(dispatched.length, 1)
})

test('funded sweep: a pending payment that expired without landing never will', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const { watcher, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  await assert.rejects(watcher.fundedSweep(makeFunding(5_000_000n, -1)), (err: unknown) => err instanceof FundedTopupError && err.code === 'not-settled')
  assert.equal(dispatched.length, 0)
})

test('funded sweep: refuses a top-up past the credit limit before anything moves, naming the most it takes', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 7_000_000n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const { watcher, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  await assert.rejects(watcher.fundedSweep(makeFunding(5_000_000n)), (err: unknown) =>
    err instanceof FundedTopupError && err.code === 'credit-limit' && err.details.maxBaseUnits === 3_000_000n + FEE)
  // A top-up that would not cover the fee and the contract's floor, even on a funded account: the
  // ordinary sweep could not take it if the funded sweep failed after the transfer.
  chain.depositsAvailable = 1_000_000n
  await assert.rejects(watcher.fundedSweep(makeFunding(1_000_000n)), (err: unknown) => err instanceof FundedTopupError && err.code === 'below-minimum')
  chain.depositsAvailable = 0n
  await assert.rejects(watcher.fundedSweep(makeFunding(1_000_000n)), (err: unknown) => err instanceof FundedTopupError && err.code === 'below-minimum')
  assert.equal(dispatched.length, 0)
})

test('funded sweep: a replayed payment answers from the chain: settled when it paid this wallet, refused when it did not', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 4_950_000n, depositsReserved: 0n, creditLimit: 100_000_000n, authorizationUsed: true, fundingTransfer: FUNDING_TX }
  const { watcher, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  assert.deepEqual(await watcher.fundedSweep(makeFunding(5_000_000n)), { fundingTxHash: FUNDING_TX })
  // Used, but the chain cannot show by which transaction yet (its logs trail its state): still pending.
  chain.fundingTransfer = undefined
  await assert.rejects(watcher.fundedSweep(makeFunding(5_000_000n)), (err: unknown) => err instanceof FundedTopupError && err.code === 'pending')
  // Used by a transaction that paid someone else.
  chain.fundingTransfer = '0x' + 'ee'.repeat(32)
  chain.fundingPaid = false
  await assert.rejects(watcher.fundedSweep(makeFunding(5_000_000n)), (err: unknown) => err instanceof FundedTopupError && err.code === 'used')
  assert.equal(dispatched.length, 0)
  assert.equal(watcher.status().sweepInFlight, false)
})

test('funded sweep: no relayer, or relayers that all refuse before sending, settle nothing; a silent one leaves it pending', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const connects: Array<{ funded?: boolean } | undefined> = []
  let dispatch: SweepDispatch = { offered: 0, accepted: false, submitted: false, declined: false }
  const { watcher, cleanup } = await makeWatcher(chain, {
    dispatch: async () => dispatch,
    connectRelayers: async (options) => { connects.push(options) },
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  const nonce = (n: number) => ({ ...makeFunding(5_000_000n), nonce: '0x' + n.toString(16).padStart(64, '0') })

  await assert.rejects(watcher.fundedSweep(nonce(1)), (err: unknown) => err instanceof FundedTopupError && err.code === 'no-relayer')
  assert.deepEqual(connects, [{ funded: true }])
  dispatch = { offered: 2, accepted: false, submitted: false, declined: true }
  await assert.rejects(watcher.fundedSweep(nonce(2)), (err: unknown) => err instanceof FundedTopupError && err.code === 'not-settled')
  // A relayer that did not answer in time may still send it: not a failure to answer with a new payment.
  dispatch = { offered: 2, accepted: false, submitted: false, declined: false }
  await assert.rejects(watcher.fundedSweep(nonce(3)), (err: unknown) => err instanceof FundedTopupError && err.code === 'pending')
  assert.equal(watcher.status().sweepInFlight, false)
})

test('funded sweep: a check offers nothing, and answers only for payments this buyer offered', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const { watcher, dispatched, cleanup } = await makeWatcher(chain, {
    dispatch: async (payload) => { dispatched.push(payload); return { offered: 1, accepted: true, submitted: true, declined: false } },
    fundingConfirmTimeoutMs: 50,
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  const funding = makeFunding(5_000_000n)

  await assert.rejects(watcher.fundedSweep(funding, { checkOnly: true }), (err: unknown) => err instanceof FundedTopupError && err.code === 'unknown')
  assert.equal(dispatched.length, 0)
  await assert.rejects(watcher.fundedSweep(funding), (err: unknown) => err instanceof FundedTopupError && err.code === 'pending')
  await assert.rejects(watcher.fundedSweep(funding, { checkOnly: true }), (err: unknown) => err instanceof FundedTopupError && err.code === 'pending')
  chain.authorizationUsed = true
  chain.fundingTransfer = FUNDING_TX
  assert.deepEqual(await watcher.fundedSweep(funding, { checkOnly: true }), { fundingTxHash: FUNDING_TX })
  assert.equal(dispatched.length, 1)
})

test('funded sweep: a payment that expires before a relayer could take it is refused before anything moves', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const { watcher, dispatched, cleanup } = await makeWatcher(chain)
  t.after(async () => { watcher.stop(); await cleanup() })

  await assert.rejects(watcher.fundedSweep(makeFunding(5_000_000n, 45)), (err: unknown) => err instanceof FundedTopupError && err.code === 'expiring')
  assert.equal(dispatched.length, 0)
  assert.equal(watcher.status().sweepInFlight, false)
})

test('funded sweep: when the sweep fails after the transfer landed, the watcher sweeps the USDC left in the wallet, with auto-sweep off', async (t) => {
  // An account with credits already, topping up the smallest amount it may.
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 4_000_000n, depositsReserved: 0n, creditLimit: 10_000_000n, authorizationUsed: false }
  const sweeps: SweepRequestPayload[] = []
  let sent = false
  // The buyer daemon's shared poll loop: the test runs its ticks.
  const intervals: Array<number | null> = []
  const { watcher, events, cleanup } = await makeWatcher(chain, {
    dispatch: async (payload) => {
      if (payload.funding) {
        // The transfer lands in the buyer's wallet; the deposit then reverts (the credit limit shrank).
        sent = true
        chain.authorizationUsed = true
        chain.fundingTransfer = FUNDING_TX
        chain.walletBalance = 1_050_000n
        return { offered: 1, accepted: true, submitted: true }
      }
      sweeps.push(payload)
      chain.walletBalance = 0n
      chain.depositsAvailable += BigInt(payload.amount) - FEE
      return { offered: 1, accepted: true, submitted: true }
    },
    // Only the payer's authorization is used on-chain; the buyer's sweep authorizations are not.
    relayClient: { ...makeRelayReader(chain), isAuthorizationUsed: async (_usdc, authorizer) => authorizer === PAYER && chain.authorizationUsed },
    getReceipt: async (authNonce) => sent && sweeps.length === 0 ? { version: 1, authNonce, status: 'rejected', fundingTxHash: FUNDING_TX, reason: 'sweep failed after funding' } : null,
    scheduler: { schedule: (_watcher, intervalMs) => { intervals.push(intervalMs) } },
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  assert.equal(watcher.mode, 'off')

  assert.deepEqual(await watcher.fundedSweep(makeFunding(1_050_000n)), { fundingTxHash: FUNDING_TX })
  await waitFor(() => !watcher.status().sweepInFlight)
  assert.equal(chain.depositsAvailable, 4_000_000n, 'nothing credited by the failed sweep')

  // The top-up kept the watch on, with no one promoting it; its next tick sweeps what is left.
  assert.notEqual(intervals.at(-1) ?? null, null)
  watcher.applyBalance(chain.walletBalance)
  await waitFor(() => sweeps.length === 1)
  assert.equal(sweeps[0]!.amount, '1050000')
  assert.equal(sweeps[0]!.funding, undefined)
  await waitFor(() => events.some((e) => e.phase === 'credited' && e.amountBaseUnits === (1_050_000n - FEE).toString()))
  assert.equal(chain.depositsAvailable, 5_000_000n)
  assert.equal(chain.walletBalance, 0n)
})

test('parseFundedTopup accepts the codec\'s shape and refuses anything else', () => {
  const funding = { from: PAYER, value: '5000000', validAfter: 1, validBefore: 2, nonce: '0x' + '44'.repeat(32), signature: '0x' + '55'.repeat(65) }
  assert.deepEqual(parseFundedTopup(funding), { ...funding, value: 5_000_000n })
  // A smart account's longer signature is fine; an odd-length or oversized one is not.
  assert.equal(parseFundedTopup({ ...funding, signature: '0x' + '66'.repeat(300) }).signature.length, 602)
  // A smart account's shorter signature too (ERC-1271 bytes are the contract's to define).
  assert.equal(parseFundedTopup({ ...funding, signature: '0x' + '66'.repeat(20) }).signature.length, 42)
  assert.throws(() => parseFundedTopup({ ...funding, signature: '0x' }), /signature/)
  assert.throws(() => parseFundedTopup({ ...funding, signature: '0x' + '6'.repeat(131) }), /signature/)
  assert.throws(() => parseFundedTopup({ ...funding, signature: '0x' + '66'.repeat(2049) }), /signature/)
  assert.throws(() => parseFundedTopup({ ...funding, value: '-1' }), /value/)
  assert.throws(() => parseFundedTopup({ ...funding, validBefore: '2' }), /validBefore/)
  assert.throws(() => parseFundedTopup(null), /object/)
})
