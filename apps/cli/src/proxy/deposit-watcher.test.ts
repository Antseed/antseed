import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  EIP1271_PROBE_DIGEST,
  EIP1271_SWEEP_ADAPTERS,
  hashSweepEip3009Digest,
  loadOrCreateIdentity,
  verifyAnySweepSignature,
} from '@antseed/node'
import type { Eip3009SignerSupportResult, SweepRequestPayload } from '@antseed/node'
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

test('deposit watcher wraps EIP-1271 signatures for allowlisted delegated wallets, self-verifies, dispatches with requireEip1271, and retries via connectEip1271Relayers', async (t) => {
  for (const adapter of EIP1271_SWEEP_ADAPTERS) {
    const chain: FakeChain = {
      walletBalance: 5_000_000n,
      depositsAvailable: 0n,
      depositsReserved: 0n,
      creditLimit: 100_000_000n,
      authorizationUsed: false,
    }
    const probeCalls: Array<{ digest: string; sig: string; from?: string }> = []
    let connectRelayersCalls = 0
    let connectEip1271Calls = 0
    let dispatchCalls = 0
    const dispatched: Array<{ payload: SweepRequestPayload; opts?: { requireEip1271?: boolean } }> = []
    const { watcher, events, cleanup } = await makeWatcher(chain, {
      relayClient: {
        ...makeRelayReader(chain),
        checkSignerSupport: async (_addr, digest, sig, opts) => {
          probeCalls.push({ digest, sig, from: opts?.from })
          // First probe (raw 65B sig): incompatible EIP-7702 delegate.
          // Second probe (wrapped sig): self-verification succeeds.
          if (probeCalls.length === 1) {
            return { supported: false, hasCode: true, delegatedTo: adapter.delegateAddress }
          }
          return { supported: true, hasCode: true, delegatedTo: adapter.delegateAddress }
        },
      },
      connectRelayers: async () => { connectRelayersCalls++ },
      connectEip1271Relayers: async () => { connectEip1271Calls++ },
      dispatch: async (payload, opts) => {
        dispatchCalls++
        dispatched.push({ payload, opts })
        if (dispatchCalls === 1) return { offered: 0, accepted: false }
        chain.authorizationUsed = true
        chain.walletBalance = 0n
        chain.depositsAvailable += BigInt(payload.amount) - FEE
        return { offered: 1, accepted: true }
      },
    })
    t.after(async () => { watcher.stop(); await cleanup() })

    await watcher.sweepNow()

    assert.equal(probeCalls.length, 2, `${adapter.id}: raw probe + wrapped self-verification`)
    assert.equal(probeCalls[0]!.from, USDC_ADDRESS)
    assert.equal(probeCalls[1]!.from, USDC_ADDRESS)
    assert.equal(connectRelayersCalls, 0)
    assert.equal(connectEip1271Calls, 1, `${adapter.id}: offered=0 with requireEip1271 uses connectEip1271Relayers`)
    assert.equal(dispatchCalls, 2)

    const sent = dispatched[0]!
    assert.deepEqual(sent.opts, { requireEip1271: true })
    const realDigest = hashSweepEip3009Digest(sent.payload, USDC_ADDRESS)
    assert.equal(probeCalls[0]!.digest, EIP1271_PROBE_DIGEST)
    assert.equal(probeCalls[1]!.digest, EIP1271_PROBE_DIGEST)
    assert.notEqual(probeCalls[0]!.digest, realDigest, 'probe must use non-spendable digest, not live EIP-3009 digest')
    assert.notEqual(probeCalls[1]!.sig, sent.payload.sig3009, 'probe must never send live sweep authorization to RPC')
    assert.equal(verifyAnySweepSignature(sent.payload, USDC_ADDRESS), 'eip1271')
    assert.deepEqual(events.map((e) => e.phase), ['sweeping', 'credited'])
  }
})

test('deposit watcher keeps raw 65B signature for plain EOAs, compatible smart accounts, and indeterminate or throwing probes', async (t) => {
  const delegate = '0x000000000000000000000000000000000000cafe'
  const cases: Array<() => Promise<Eip3009SignerSupportResult>> = [
    async () => ({ supported: true, hasCode: false }),
    async () => ({ supported: true, hasCode: true, delegatedTo: delegate }),
    async () => ({ supported: true, hasCode: false, indeterminate: true }),
    async () => { throw new Error('transient rpc failure') },
  ]
  for (const checkSignerSupport of cases) {
    const chain: FakeChain = {
      walletBalance: 5_000_000n,
      depositsAvailable: 0n,
      depositsReserved: 0n,
      creditLimit: 100_000_000n,
      authorizationUsed: false,
    }
    const dispatchedOpts: Array<{ requireEip1271?: boolean } | undefined> = []
    const { watcher, events, dispatched, cleanup } = await makeWatcher(chain, {
      relayClient: { ...makeRelayReader(chain), checkSignerSupport },
      dispatch: async (payload, opts) => {
        dispatched.push(payload)
        dispatchedOpts.push(opts)
        chain.authorizationUsed = true
        chain.walletBalance = 0n
        return { offered: 1, accepted: true }
      },
    })
    t.after(async () => { watcher.stop(); await cleanup() })

    await watcher.sweepNow()
    assert.equal(dispatched.length, 1)
    assert.equal(dispatchedOpts[0], undefined)
    assert.equal(verifyAnySweepSignature(dispatched[0]!, USDC_ADDRESS), 'raw')
    assert.deepEqual(events.map((e) => e.phase), ['sweeping', 'credited'])
  }
})

test('deposit watcher aborts without flashing sweeping or dispatching when no adapter matches or wrapped self-verification rejects', async (t) => {
  const smaDelegate = EIP1271_SWEEP_ADAPTERS.find((a) => a.id === 'SemiModularAccount7702')!.delegateAddress
  const unknownDelegate = '0x000000000000000000000000000000000000dEaD'
  const cases: Array<{
    name: string
    checkSignerSupport: () => Promise<Eip3009SignerSupportResult>
    pattern: RegExp
  }> = [
    {
      name: 'non-7702 smart contract',
      checkSignerSupport: async () => ({ supported: false, hasCode: true }),
      pattern: /blocks automatic USDC deposits/i,
    },
    {
      name: 'unknown EIP-7702 delegate',
      checkSignerSupport: async () => ({ supported: false, hasCode: true, delegatedTo: unknownDelegate }),
      pattern: /blocks automatic USDC deposits/i,
    },
    {
      name: 'known adapter whose wrapped signature is rejected by custom account config',
      checkSignerSupport: async () => ({ supported: false, hasCode: true, delegatedTo: smaDelegate }),
      pattern: /signature configuration blocks automatic USDC deposits/i,
    },
  ]

  for (const tc of cases) {
    const chain: FakeChain = {
      walletBalance: 5_000_000n,
      depositsAvailable: 0n,
      depositsReserved: 0n,
      creditLimit: 100_000_000n,
      authorizationUsed: false,
    }
    let connectCalls = 0
    const { watcher, events, dispatched, cleanup } = await makeWatcher(chain, {
      relayClient: { ...makeRelayReader(chain), checkSignerSupport: tc.checkSignerSupport },
      connectRelayers: async () => { connectCalls++ },
      connectEip1271Relayers: async () => { connectCalls++ },
    })
    t.after(async () => { watcher.stop(); await cleanup() })

    await watcher.sweepNow()
    assert.equal(dispatched.length, 0, tc.name)
    assert.equal(connectCalls, 0, tc.name)
    assert.deepEqual(events.map((e) => e.phase), ['error'], tc.name)
    assert.match(events[0]!.error ?? '', tc.pattern, tc.name)
  }
})

test('deposit watcher checks USDC domain before probing and bounds hanging connectEip1271Relayers', async (t) => {
  const bizDelegate = EIP1271_SWEEP_ADAPTERS.find((a) => a.id === 'Biz.v1.0.0')!.delegateAddress
  const chain: FakeChain = {
    walletBalance: 5_000_000n,
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  let domainOk = false
  let probeCalls = 0
  const { watcher, events, cleanup } = await makeWatcher(chain, {
    relayClient: {
      ...makeRelayReader(chain),
      verifyUsdcDomain: async () => domainOk,
      checkSignerSupport: async () => {
        probeCalls++
        return probeCalls % 2 === 1
          ? { supported: false, hasCode: true, delegatedTo: bizDelegate }
          : { supported: true, hasCode: true, delegatedTo: bizDelegate }
      },
    },
    connectEip1271Relayers: () => new Promise<void>(() => {}),
    connectEip1271RelayersTimeoutMs: 40,
    dispatch: async () => ({ offered: 0, accepted: false }),
  })
  t.after(async () => { watcher.stop(); await cleanup() })

  // Domain mismatch refuses before probing or flashing sweeping.
  await watcher.sweepNow()
  assert.equal(probeCalls, 0)
  assert.deepEqual(events.map((e) => e.phase), ['error'])
  assert.match(events.at(-1)?.error ?? '', /domain mismatch/i)

  // Hanging connectEip1271Relayers is bounded and emits a clear EIP-1271 relayer error.
  domainOk = true
  const started = Date.now()
  await watcher.sweepNow()
  assert.ok(Date.now() - started < 2_000, 'hanging connectEip1271Relayers must be bounded')
  assert.equal(probeCalls, 2)
  assert.match(events.at(-1)?.error ?? '', /EIP-1271 smart-account sweeps/)
})

test('deposit watcher backs off EIP-1271 relayer discovery exponentially up to 15 min when no capable relayer exists, and resets on offer', async (t) => {
  const smaDelegate = EIP1271_SWEEP_ADAPTERS.find((a) => a.id === 'SemiModularAccount7702')!.delegateAddress
  const chain: FakeChain = {
    walletBalance: 5_000_000n,
    depositsAvailable: 0n,
    depositsReserved: 0n,
    creditLimit: 100_000_000n,
    authorizationUsed: false,
  }
  let connectEip1271Calls = 0
  let capableOnline = false
  let probeSeq = 0
  const { watcher, events, cleanup } = await makeWatcher(chain, {
    relayClient: {
      ...makeRelayReader(chain),
      checkSignerSupport: async () => {
        probeSeq++
        return probeSeq % 2 === 1
          ? { supported: false, hasCode: true, delegatedTo: smaDelegate }
          : { supported: true, hasCode: true, delegatedTo: smaDelegate }
      },
    },
    connectEip1271Relayers: async () => { connectEip1271Calls++ },
    dispatch: async (payload) => {
      if (!capableOnline) return { offered: 0, accepted: false }
      chain.authorizationUsed = true
      chain.walletBalance = 0n
      chain.depositsAvailable += BigInt(payload.amount) - FEE
      return { offered: 1, accepted: true }
    },
  })
  t.after(async () => { watcher.stop(); await cleanup() })
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })

  // Attempt 1 via applyBalance: sets _lastBalance, runs discovery, fails -> 60s backoff (streak 1).
  watcher.applyBalance(chain.walletBalance)
  await waitFor(() => !watcher.status().sweepInFlight && events.some((e) => e.phase === 'error'))
  assert.equal(connectEip1271Calls, 1)

  // Inside 60s backoff: applyBalance does NOT retry.
  t.mock.timers.tick(30_000)
  watcher.applyBalance(chain.walletBalance)
  assert.equal(watcher.status().sweepInFlight, false)
  assert.equal(connectEip1271Calls, 1)

  // Past 60s -> Attempt 2 via applyBalance runs discovery, fails -> 120s backoff (streak 2).
  t.mock.timers.tick(31_000)
  const errorsBefore2 = events.filter((e) => e.phase === 'error').length
  watcher.applyBalance(chain.walletBalance)
  await waitFor(() => !watcher.status().sweepInFlight && events.filter((e) => e.phase === 'error').length > errorsBefore2)
  assert.equal(connectEip1271Calls, 2)

  // At +90s (< 120s): applyBalance stays quiet, and an explicit sweepNow skips full discovery.
  t.mock.timers.tick(90_000)
  watcher.applyBalance(chain.walletBalance)
  assert.equal(watcher.status().sweepInFlight, false)
  await watcher.sweepNow()
  assert.equal(connectEip1271Calls, 2, 'explicit sweep inside backoff window skips full discovery')

  // Past 120s -> Attempt 3 runs discovery, fails -> 240s backoff (streak 3).
  t.mock.timers.tick(31_000)
  await watcher.sweepNow()
  assert.equal(connectEip1271Calls, 3)

  // Cap check: after 3 more consecutive failures past each window (240s, 480s, 900s), backoff caps at 15 min (900s).
  for (const waitMs of [241_000, 481_000, 901_000]) {
    t.mock.timers.tick(waitMs)
    await watcher.sweepNow()
  }
  assert.equal(connectEip1271Calls, 6)
  // At 899s (< 15 min cap), applyBalance still holds off; at +2s (901s), capable relayer lands and resets backoff.
  t.mock.timers.tick(899_000)
  watcher.applyBalance(chain.walletBalance)
  assert.equal(watcher.status().sweepInFlight, false)
  assert.equal(connectEip1271Calls, 6)

  capableOnline = true
  t.mock.timers.tick(2_000)
  watcher.applyBalance(chain.walletBalance)
  await waitFor(() => events.some((e) => e.phase === 'credited'))
  assert.equal(events.at(-1)?.phase, 'credited')
})
