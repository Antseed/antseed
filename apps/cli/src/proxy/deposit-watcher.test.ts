import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadOrCreateIdentity } from '@antseed/node'
import type { SweepRequestPayload, TransferRequestPayload } from '@antseed/node'
import {
  DEPOSIT_WATCH_ACTIVE_TTL_MS,
  DepositWatcher,
  type DepositWatchEvent,
  type DepositWatcherDeps,
  type DepositWatcherDepositsReader,
  type DepositWatcherRelayReader,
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

function transferTopup(value: bigint) {
  const now = Math.floor(Date.now() / 1000)
  return { from: PAYER, value, validAfter: now - 5, validBefore: now + 300, nonce: '0x' + '44'.repeat(32), signature: '0x' + '55'.repeat(65) }
}

test('a relayed transfer goes to relayers of transfers, into the buyer\'s own wallet, and the watch turns active', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 100_000_000n, authorizationUsed: false }
  const sent: TransferRequestPayload[] = []
  const connects: Array<{ transfers?: boolean } | undefined> = []
  let attempted = 0
  const { watcher, cleanup } = await makeWatcher(chain, {
    dispatchTransfer: async (payload) => {
      sent.push(payload)
      return { offered: attempted, accepted: attempted > 0, attempted }
    },
    // No relayer of transfers is connected at first; connecting finds one.
    connectRelayers: async (options) => {
      connects.push(options)
      attempted = 1
    },
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  const transfer = transferTopup(5_000_000n)
  const result = await watcher.relayTransfer(transfer)
  assert.deepEqual(result, { attempted: 1, accepted: true })
  assert.deepEqual(connects, [{ transfers: true }])
  assert.equal(sent.length, 2)
  assert.deepEqual(sent[1], {
    version: 1, evmChainId: 8453, token: USDC_ADDRESS, from: PAYER, to: watcher.status().address,
    value: '5000000', validAfter: transfer.validAfter, validBefore: transfer.validBefore, nonce: transfer.nonce, signature: transfer.signature,
  })
  assert.equal(watcher.status().mode, 'active')
})

test('a relayed transfer is refused before it goes anywhere: no relayer, below the minimum, or past the credit limit', async (t) => {
  const chain: FakeChain = { walletBalance: 2_050_000n, depositsAvailable: 90_000_000n, depositsReserved: 0n, creditLimit: 100_000_000n, authorizationUsed: false }
  let sends = 0
  const { watcher, cleanup } = await makeWatcher(chain, {
    dispatchTransfer: async () => { sends++; return { offered: 0, accepted: false, attempted: 0 } },
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  // Below the deposit floor plus the fee: the sweep after it could never take it.
  assert.deepEqual(await watcher.relayTransfer(transferTopup(1_000_000n)), { refused: 'below-minimum', minBaseUnits: 1_050_000n })
  assert.equal(sends, 0)
  // $10 of headroom, $2.05 already waiting in the wallet, one $0.05 fee for the sweep that takes both:
  // at most $8 more.
  assert.deepEqual(await watcher.relayTransfer(transferTopup(9_000_000n)), { refused: 'credit-limit', maxBaseUnits: 8_000_000n })
  assert.equal(sends, 0)
  // Within the limit, but no relayer of transfers is reachable even after connecting.
  assert.deepEqual(await watcher.relayTransfer(transferTopup(5_000_000n)), { refused: 'no-relayer' })
  assert.equal(sends, 2)

  const { watcher: without, cleanup: cleanupWithout } = await makeWatcher(chain)
  t.after(async () => { without.stop(); await cleanupWithout() })
  assert.deepEqual(await without.relayTransfer(transferTopup(5_000_000n)), { refused: 'no-relayer' })
})

test('two top-ups at once cannot both claim the same room; a landed one stops holding it', async (t) => {
  // $10 of headroom and nothing in the wallet.
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 90_000_000n, depositsReserved: 0n, creditLimit: 100_000_000n, authorizationUsed: false }
  const landed = new Set<string>()
  const { watcher, cleanup } = await makeWatcher(chain, {
    dispatchTransfer: async () => ({ offered: 1, accepted: true, attempted: 1 }),
    relayClient: { ...makeRelayReader(chain), isAuthorizationUsed: async (_usdc, _from, nonce) => landed.has(nonce) },
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  const first = { ...transferTopup(6_000_000n), nonce: '0x' + 'a1'.repeat(32) }
  const second = { ...transferTopup(6_000_000n), nonce: '0x' + 'a2'.repeat(32) }
  const [a, b] = await Promise.all([watcher.relayTransfer(first), watcher.relayTransfer(second)])
  assert.deepEqual(a, { attempted: 1, accepted: true })
  assert.deepEqual(b, { refused: 'credit-limit', maxBaseUnits: 4_050_000n })

  // The first lands in the wallet: its room is now held by the wallet balance, not twice.
  landed.add(first.nonce)
  chain.walletBalance = 6_000_000n
  assert.deepEqual(await watcher.relayTransfer(second), { refused: 'credit-limit', maxBaseUnits: 4_050_000n })
  assert.deepEqual(await watcher.relayTransfer({ ...second, value: 4_000_000n }), { attempted: 1, accepted: true })
})

test('a top-up whose balance read is slow still counts one admitted, landed and let go meanwhile', async (t) => {
  // $10 of headroom; every transfer lands as soon as it is dispatched.
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 90_000_000n, depositsReserved: 0n, creditLimit: 100_000_000n, authorizationUsed: false }
  const landed = new Set<string>()
  let stalled: { reached: () => void; release: Promise<void> } | null = null
  let release = (): void => {}
  const reader = makeDepositsReader(chain)
  const { watcher, cleanup } = await makeWatcher(chain, {
    dispatchTransfer: async (payload) => {
      landed.add(payload.nonce)
      chain.walletBalance += BigInt(payload.value)
      return { offered: 1, accepted: true, attempted: 1 }
    },
    relayClient: { ...makeRelayReader(chain), isAuthorizationUsed: async (_usdc, _from, nonce) => landed.has(nonce) },
    depositsClient: {
      ...reader,
      getUSDCBalance: async () => {
        const balance = chain.walletBalance
        const stall = stalled
        if (!stall) return balance
        stalled = null
        // This read was taken now; its answer arrives later.
        stall.reached()
        await stall.release
        return balance
      },
    },
  })
  t.after(async () => { watcher.stop(); await cleanup() })

  // The first top-up ($6) reads an empty wallet, and its answer is slow...
  const reached = new Promise<void>((resolve) => {
    stalled = { reached: resolve, release: new Promise<void>((done) => { release = done }) }
  })
  const first = watcher.relayTransfer({ ...transferTopup(6_000_000n), nonce: '0x' + 'b1'.repeat(32) })
  await reached
  // ...while a second ($6) could be admitted and land, and a third ($2) let its hold go.
  const second = watcher.relayTransfer({ ...transferTopup(6_000_000n), nonce: '0x' + 'b2'.repeat(32) })
  const third = watcher.relayTransfer({ ...transferTopup(2_000_000n), nonce: '0x' + 'b3'.repeat(32) })
  await Promise.race([Promise.all([second, third]), new Promise((resolve) => setTimeout(resolve, 20))])
  release()

  // Only one $6 top-up fits the $10.
  assert.deepEqual(await first, { attempted: 1, accepted: true })
  assert.deepEqual(await second, { refused: 'credit-limit', maxBaseUnits: 4_050_000n })
  assert.deepEqual(await third, { attempted: 1, accepted: true })
})

test('sweep terms are the fee and floor a sweep applies, read once, and null while either is unread', async (t) => {
  const chain: FakeChain = { walletBalance: 0n, depositsAvailable: 0n, depositsReserved: 0n, creditLimit: 100_000_000n, authorizationUsed: false }
  let up = false
  let reads = 0
  const { watcher, cleanup } = await makeWatcher(chain, {
    depositsClient: {
      ...makeDepositsReader(chain),
      getMinBuyerDeposit: async () => {
        reads += 1
        if (!up) throw new Error('rpc down')
        return 2_000_000n
      },
    },
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  assert.equal(await watcher.sweepTerms(), null, 'never the assumed $1')
  up = true
  assert.deepEqual(await watcher.sweepTerms(), { fee: FEE, minimum: 2_000_000n + FEE })
  await watcher.sweepTerms()
  assert.equal(reads, 2)
})
