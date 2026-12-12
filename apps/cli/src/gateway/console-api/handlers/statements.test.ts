import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { AntsChainConfig } from '@antseed/ants'
import type { SettlementRead } from '../../services/statements.js'
import { GatewayStore } from '../../store.js'
import { ConsoleRouter } from '../router.js'
import type { BillingProfile, PurchaseStatement, StatementSummary } from '../types.js'
import { call, fakeDeps, fakeRequireWorkspaceAccess, memberPrincipal, rejectsWith, startFakeBuyer, type FakeBuyer } from './network-test-helpers.js'
import { registerWalletRoutes } from './wallet.js'

// Obvious fakes: fixed test addresses and hashes, never real ones.
const WALLET = `0x${'11'.repeat(20)}`
const SELLER_A = '1a'.repeat(20)
const SELLER_B = '2b'.repeat(20)
const ROUTER = '3c'.repeat(20)
const OCT = Date.UTC(2026, 9, 1)
const NOV = Date.UTC(2026, 10, 1)
const MID_OCT = Date.UTC(2026, 9, 15)
const DEC = Date.UTC(2026, 11, 5)
const CHAIN = { chainId: 'base-sepolia', evmChainId: 84532, rpcUrl: 'http://127.0.0.1:1', explorerApiUrl: 'https://explorer.test' } as AntsChainConfig

let dir: string
let store: GatewayStore
let buyer: FakeBuyer
let workspaceId: string
let ownerId: string
let now = MID_OCT
let explorerDown = false
/** How far the explorer has indexed (block time, epoch ms). */
let indexedAt = Date.UTC(2027, 0, 1)
/** The explorer also indexes another chain (its rows could be that chain's). */
let alsoIndexed = false
/** Deposits the buyer recorded for the wallet. */
let history: string[] = []
const LATE_DEPOSIT = `0x${'e4'.repeat(32)}`
/** A deposit of March 2026 whose check waits for `depositGate`. */
const SLOW_DEPOSIT = `0x${'e5'.repeat(32)}`
let ledgerSeq = 0
/** The buyer's payment channels (`GET /_antseed/channels`), and whether reading them fails. */
let channels: Array<Record<string, unknown>> = []
let channelsDown = false
/** The month the explorer is asked for; it answers once `explorerGate` resolves, when set. */
let explorerMonth = [OCT, NOV]
let explorerGate: Promise<void> | null = null
/** Deposit checks wait for this, when set. */
let depositGate: Promise<void> | null = null
/** Runs while the route resolves the workspace wallet (to move the clock meanwhile). */
let resolvingWallet: (() => void) | null = null

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'antseed-statements-'))
  store = new GatewayStore(dir, () => now)
  ownerId = store.createOwner({ label: 'Dana', email: 'dana@example.com' }).id
  workspaceId = store.defaultWorkspace().id
  buyer = await startFakeBuyer({
    'GET /_antseed/deposits/history': () => ({ body: { ok: true, address: WALLET, deposits: history.map((txHash) => ({ txHash })) } }),
    'GET /_antseed/channels': () => (channelsDown ? { status: 500, body: { ok: false, error: 'boom' } } : { body: { ok: true, channels } }),
  })
  spend(SELLER_A, 'qwen3-coder', 1_500_000, 'r1', OCT + 1000, { input: 1000, cached: 400, output: 200 })
  spend(SELLER_A, 'qwen3-coder', 500_000, 'r1', OCT + 2000, { input: 0, cached: 0, output: 0 }) // a second charge of the same request
  spend(SELLER_A, 'qwen3-coder', 2_000_000, 'r2', OCT + 3000, { input: 2000, cached: 0, output: 300 })
  spend(SELLER_B, 'deepseek-v3', 3_000_000, 'r3', OCT + 4000, { input: 500, cached: 0, output: 100 })
  spend(ROUTER, 'router-svc', 10_000, 'r3', OCT + 4000, { input: 0, cached: 0, output: 0 }, true)
  spend(SELLER_B, 'deepseek-v3', 9_000_000, 'r4', NOV + 1000, { input: 1, cached: 0, output: 1 }) // November: not on October's statement
  store.insertDeposit({ txHash: `0x${'e1'.repeat(32)}`, workspaceId, wallet: WALLET, kind: 'transfer', creditedUsdc: 100_000_000, feeUsdc: 0, blockNumber: 1, blockTime: OCT + 500, sources: [] })
  store.insertDeposit({ txHash: `0x${'e2'.repeat(32)}`, workspaceId, wallet: WALLET, kind: 'relay', creditedUsdc: 99_990_000, feeUsdc: 10_000, blockNumber: 2, blockTime: OCT + 600, sources: [] })
  store.insertDeposit({ txHash: `0x${'e3'.repeat(32)}`, workspaceId, wallet: WALLET, kind: 'transfer', creditedUsdc: 5_000_000, feeUsdc: 0, blockNumber: 3, blockTime: OCT - 1000, sources: [] })
})

after(async () => {
  await buyer.close()
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function spend(seller: string, model: string, amountUsdc: number, tag: string, at: number, tokens: { input: number; cached: number; output: number }, routingFee = false): void {
  store.recordLedgerEntry({
    kind: 'spend', keyId: 'key-1', buyerIdentity: 'default', amountUsdc, externalRef: `spend:test:${ledgerSeq++}`, requestTag: tag,
    sellerPeerId: seller, inputTokens: tokens.input, cachedInputTokens: tokens.cached, outputTokens: tokens.output, createdAt: at,
    workspaceId, memberId: ownerId, model, routingFee,
  })
}

function setup(): ConsoleRouter {
  const router = new ConsoleRouter()
  registerWalletRoutes(router, fakeDeps(store, () => now), {
    buyer: buyer.client,
    requireWorkspaceAccess: fakeRequireWorkspaceAccess,
    walletAddress: async () => { resolvingWallet?.(); return WALLET },
    resolveChain: async () => CHAIN,
    verifyDeposit: async (_chain, txHash, wallet) => {
      await depositGate
      if (txHash === SLOW_DEPOSIT) return { txHash, wallet, kind: 'transfer', creditedUsdc: 30_000_000, feeUsdc: 0, blockNumber: 5, blockTime: Date.UTC(2026, 2, 9), sources: [] }
      return txHash === LATE_DEPOSIT ? { txHash, wallet, kind: 'transfer', creditedUsdc: 20_000_000, feeUsdc: 0, blockNumber: 4, blockTime: OCT + 50_000, sources: [] } : null
    },
    statements: {
      fetchSettlements: async (url, buyerAddress, from, to): Promise<SettlementRead> => {
        await explorerGate
        if (explorerDown) throw new Error('explorer unreachable')
        assert.equal(url, 'https://explorer.test')
        assert.equal(buyerAddress, WALLET)
        assert.deepEqual([from, to], explorerMonth)
        return {
          settlements: [
            { seller: `0x${SELLER_A}`, channelId: null, txHash: `0x${'f1'.repeat(32)}`, time: OCT + 10_000, amountUsdc: 4_000_000 },
            { seller: `0x${SELLER_B}`, channelId: null, txHash: `0x${'f2'.repeat(32)}`, time: OCT + 20_000, amountUsdc: 3_000_000 },
          ].filter((settlement) => settlement.time <= indexedAt),
          indexed: [{ chainId: CHAIN.evmChainId, at: indexedAt }, ...(alsoIndexed ? [{ chainId: 1, at: Date.UTC(2030, 0, 1) }] : [])],
        }
      },
      responseDeadlineMs: 50,
      peers: async () => new Map([[SELLER_A, { name: 'Northwind', verificationLinks: [{ kind: 'domain' as const, label: 'northwind.example', href: 'https://northwind.example' }] }]]),
    },
  })
  return router
}

const admin = () => memberPrincipal(ownerId, { [workspaceId]: 'admin' }, 'owner')
const plainMember = () => memberPrincipal(ownerId, { [workspaceId]: 'member' })
const PROFILE = { companyName: 'Voorbeeld B.V.', address: 'Keizersgracht 1\n1015 CJ Amsterdam', country: 'Netherlands', vatNumber: 'nl 0000.00000 B01', registrationNumber: '12345678', notes: 'PO 4500012345' }

test('a month in progress is an open draft: purchases per seller and model, settlements, money in', async () => {
  now = MID_OCT
  const statement = await call(setup(), 'GET', `/workspaces/${workspaceId}/statements/2026-10`, admin()) as PurchaseStatement
  assert.equal(statement.status, 'open')
  assert.equal(statement.issuedAt, null)
  assert.equal(statement.buyer, null)
  assert.equal(statement.total, '7.010000')
  assert.equal(statement.requests, 3, 'r1 counts once although it was charged twice; the routing fee is not a request')

  const [first, second, third] = statement.suppliers
  assert.equal(first!.peerId, `0x${SELLER_A}`)
  assert.equal(first!.name, 'Northwind')
  assert.equal(first!.verificationLinks[0]!.label, 'northwind.example')
  assert.deepEqual(first!.lines, [{ service: 'qwen3-coder', kind: 'inference', requests: 2, inputTokens: 3000, cachedInputTokens: 400, outputTokens: 500, amount: '4.000000' }])
  assert.deepEqual(first!.settlements, [{ txHash: `0x${'f1'.repeat(32)}`, time: OCT + 10_000, amount: '4.000000' }])
  assert.equal(second!.peerId, `0x${SELLER_B}`)
  assert.equal(second!.name, null)
  assert.equal(second!.total, '3.000000')
  assert.equal(third!.lines[0]!.kind, 'routing')
  assert.deepEqual(third!.settlements, [], 'the explorer listed no settlement with the router this month')

  assert.deepEqual(statement.funding.deposits.map((deposit) => deposit.txHash), [`0x${'e1'.repeat(32)}`], 'September\'s transfer and the sweep are not money in')
  assert.equal(statement.funding.total, '100.000000')
  assert.equal(statement.funding.relayFees, '0.010000')
  assert.equal(statement.settlementsSource, 'https://explorer.test')
  assert.equal(store.getStatement(workspaceId, '2026-10'), null, 'a draft is not kept')
})

test('billing details: any company, kept as entered; members cannot see them', async () => {
  const router = setup()
  await rejectsWith(call(router, 'GET', `/workspaces/${workspaceId}/billing-profile`, plainMember()), 403)
  assert.equal(await call(router, 'GET', `/workspaces/${workspaceId}/billing-profile`, admin()), null)
  await rejectsWith(call(router, 'PUT', `/workspaces/${workspaceId}/billing-profile`, admin(), { ...PROFILE, companyName: ' ' }), 400, 'invalid_billing_profile')
  await rejectsWith(call(router, 'PUT', `/workspaces/${workspaceId}/billing-profile`, admin(), { ...PROFILE, notes: 'x'.repeat(1001) }), 400, 'invalid_billing_profile')

  const elsewhere = await call(router, 'PUT', `/workspaces/${workspaceId}/billing-profile`, admin(), { ...PROFILE, country: null, vatNumber: 'EIN 12-3456789', notes: null }) as BillingProfile
  assert.equal(elsewhere.country, '')
  assert.equal(elsewhere.vatNumber, 'EIN 12-3456789', 'a tax ID is not checked or reformatted')
  assert.equal(elsewhere.notes, null)
  const saved = await call(router, 'PUT', `/workspaces/${workspaceId}/billing-profile`, admin(), PROFILE) as BillingProfile
  assert.equal(saved.country, 'Netherlands')
  assert.equal(saved.vatNumber, 'nl 0000.00000 B01')
  assert.equal(saved.notes, 'PO 4500012345')
  assert.equal(store.listAudit({ action: 'billing.update' }).entries.length, 2)
})

test('a month is not final without billing details, or while the explorer cannot be read', async () => {
  now = NOV + 2 * 24 * 60 * 60 * 1000
  const router = setup()
  store.deleteBillingProfile(workspaceId)
  assert.equal((await call(router, 'GET', `/workspaces/${workspaceId}/statements/2026-10`, admin()) as PurchaseStatement).status, 'open')

  await call(router, 'PUT', `/workspaces/${workspaceId}/billing-profile`, admin(), PROFILE)
  explorerDown = true
  const unread = await call(setup(), 'GET', `/workspaces/${workspaceId}/statements/2026-10`, admin()) as PurchaseStatement
  assert.equal(unread.status, 'open')
  assert.equal(unread.settlementsSource, null)
  assert.equal(unread.suppliers[0]!.settlements, null)
  explorerDown = false
})

test('a month is not final while the buyer\'s payment channels cannot be read', async () => {
  now = NOV + 2 * 24 * 60 * 60 * 1000
  channelsDown = true
  const unread = await call(setup(), 'GET', `/workspaces/${workspaceId}/statements/2026-10`, admin()) as PurchaseStatement
  channelsDown = false
  assert.equal(unread.status, 'open', 'a delegated seller\'s settlements could not be put with its purchases')
  assert.equal(unread.suppliers[0]!.settlements, null)
  assert.equal(store.getStatement(workspaceId, '2026-10'), null)
})

test('a month is not final while the explorer has not indexed past its end', async () => {
  now = NOV + 2 * 24 * 60 * 60 * 1000
  const path = `/workspaces/${workspaceId}/statements/2026-10`
  indexedAt = OCT + 15_000 // behind: the second settlement is not indexed yet
  const lagging = await call(setup(), 'GET', path, admin()) as PurchaseStatement
  assert.equal(lagging.status, 'open')
  assert.equal(lagging.suppliers[0]!.settlements, null, 'a list that may be incomplete is not shown as the payments')
  assert.equal(store.getStatement(workspaceId, '2026-10'), null)
  indexedAt = Date.UTC(2027, 0, 1)

  alsoIndexed = true
  const twoChains = await call(setup(), 'GET', path, admin()) as PurchaseStatement
  assert.equal(twoChains.status, 'open', 'an explorer indexing two chains may list the other chain\'s settlements')
  assert.equal(twoChains.settlementsSource, null)
  alsoIndexed = false
  assert.equal(store.getStatement(workspaceId, '2026-10'), null)
})

test('a month is not final on a settlement list cached before the explorer went down', async () => {
  const router = setup()
  const path = `/workspaces/${workspaceId}/statements/2026-10`
  now = NOV + 24 * 60 * 60 * 1000 - 10 * 60 * 1000 // ten minutes before the grace period ends: a draft, settlements cached
  assert.equal((await call(router, 'GET', path, admin()) as PurchaseStatement).status, 'open')
  now += 20 * 60 * 1000
  explorerDown = true
  const stale = await call(router, 'GET', path, admin()) as PurchaseStatement
  assert.equal(stale.status, 'open')
  assert.equal(stale.settlementsPending, true, 'the earlier list is shown while a new read runs, and never issued')
  assert.equal(store.getStatement(workspaceId, '2026-10'), null)
  await new Promise((resolve) => setImmediate(resolve))
  const failed = await call(router, 'GET', path, admin()) as PurchaseStatement
  assert.equal(failed.status, 'open')
  assert.equal(failed.settlementsPending, undefined)
  assert.equal(failed.settlementsSource, null, 'once the new read failed, the earlier list is not shown as the payments')
  assert.equal(store.getStatement(workspaceId, '2026-10'), null)
  explorerDown = false
})

test('a month a day after its end is final: kept as issued, unchanged by later spend; its money in is read again', async () => {
  now = NOV + 2 * 24 * 60 * 60 * 1000
  const router = setup()
  const path = `/workspaces/${workspaceId}/statements/2026-10`
  const issued = await call(router, 'GET', path, admin()) as PurchaseStatement
  assert.equal(issued.status, 'final')
  assert.equal(issued.issuedAt, now)
  assert.equal(issued.buyer?.companyName, 'Voorbeeld B.V.')
  assert.match(issued.reference, /^PS-2026-10-[A-Z0-9]{1,6}$/)
  assert.equal(issued.funding.total, '100.000000')
  assert.equal(issued.suppliers.find((supplier) => supplier.peerId === `0x${SELLER_B}`)!.settlements!.length, 1, 'issued once the explorer caught up')

  spend(SELLER_A, 'qwen3-coder', 1_000_000, 'late', OCT + 5000, { input: 1, cached: 0, output: 1 })
  // An October transfer the buyer records only now (its sweep waited for credit headroom), checked on-chain when the statement is next read.
  history = [LATE_DEPOSIT]
  now += 60_000
  const again = await call(setup(), 'GET', path, admin()) as PurchaseStatement
  const { funding, ...rest } = again
  const { funding: issuedFunding, ...issuedRest } = issued
  assert.deepEqual(rest, issuedRest, 'purchases and buyer are as issued')
  assert.ok(funding.deposits.some((deposit) => deposit.txHash === LATE_DEPOSIT), 'the transfer recorded after issue is listed')
  assert.equal(funding.total, '120.000000')
  assert.equal(funding.asOf, now)
  assert.equal(issuedFunding.asOf, now - 60_000)
  assert.equal(store.listAudit({ action: 'statement.issue' }).entries.length, 1)

  const list = await call(router, 'GET', `/workspaces/${workspaceId}/statements`, admin()) as StatementSummary[]
  assert.deepEqual(list.map((entry) => [entry.period, entry.status, entry.purchases]), [['2026-11', 'open', '9.000000'], ['2026-10', 'final', '7.010000']])
})

test('a routed purchase is listed under the model the seller served, even when spend arrives before the response names it', () => {
  const { key } = store.createKey({ label: 'routed', workspaceId, ownerMemberId: ownerId, limits: { daily: null, weekly: null, monthly: null, total: null }, expiresAt: null })
  store.startRequest({ tag: 'routed-1', keyId: key.id, buyerIdentity: 'default', method: 'POST', path: '/v1/chat/completions', model: 'alpha-route', startedAt: DEC })
  const charge = (amountUsdc: number, routingFee: boolean, seller: string) => store.recordLedgerEntry({
    kind: 'spend', keyId: key.id, buyerIdentity: 'default', amountUsdc, externalRef: `spend:test:${ledgerSeq++}`, requestTag: 'routed-1',
    sellerPeerId: seller, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, createdAt: DEC + 1, routingFee,
  })
  charge(10_000, true, ROUTER)
  charge(2_000_000, false, SELLER_A)
  store.recordRequestOutcome('routed-1', { sellerPeerId: SELLER_A, servedModel: 'gpt-5', router: { peerId: `0x${ROUTER}`, service: 'alpha-route', rank: 1 } })
  charge(1_000_000, false, SELLER_A) // a later charge of the same request, after the response named the model
  const lines = store.statementLines(workspaceId, DEC, DEC + 1000).map((line) => [line.sellerPeerId, line.model, line.routingFee, line.spentUsdc])
  assert.deepEqual(lines.sort(), [[ROUTER, 'alpha-route', true, 10_000], [SELLER_A, 'gpt-5', false, 3_000_000]].sort())
})

test('a wallet shared with another workspace: its settlements are shown as the wallet\'s, and a seller only the other one bought from is left out', async () => {
  const other = store.createWorkspace({ name: 'Research', buyerIdentity: 'default' })
  const SELLER_C = '5e'.repeat(20)
  const at = Date.UTC(2026, 8, 10)
  store.recordLedgerEntry({
    kind: 'spend', keyId: 'key-2', buyerIdentity: 'default', amountUsdc: 1_000_000, externalRef: `spend:test:${ledgerSeq++}`, requestTag: 'other-1',
    sellerPeerId: SELLER_C, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, createdAt: at, workspaceId: other.id, memberId: ownerId, model: 'glm-5', routingFee: false,
  })
  spend(SELLER_A, 'qwen3-coder', 500_000, 'mine-1', at, { input: 1, cached: 0, output: 1 })
  const settled = (txHash: string, seller: string) => ({ seller: `0x${seller}`, channelId: null, txHash, time: at + 1000, amountUsdc: 1_500_000 })
  const router = new ConsoleRouter()
  registerWalletRoutes(router, fakeDeps(store, () => now), {
    buyer: buyer.client, requireWorkspaceAccess: fakeRequireWorkspaceAccess, walletAddress: async () => WALLET, resolveChain: async () => CHAIN,
    statements: {
      fetchSettlements: async () => ({ settlements: [settled(`0x${'c1'.repeat(32)}`, SELLER_A), settled(`0x${'c2'.repeat(32)}`, SELLER_C)], indexed: [{ chainId: CHAIN.evmChainId, at: indexedAt }] }),
      peers: async () => new Map(),
    },
  })
  const statement = await call(router, 'GET', `/workspaces/${workspaceId}/statements/2026-09`, admin()) as PurchaseStatement
  assert.equal(statement.sharedWallet, 1, 'counted, not named: an admin of this workspace may not see Research')
  assert.ok(!JSON.stringify(statement).includes('Research'))
  assert.deepEqual(statement.suppliers.map((supplier) => supplier.peerId), [`0x${SELLER_A}`], 'the seller only Research bought from is not on this statement')
  assert.equal(statement.suppliers[0]!.settlements!.length, 1)

  // November: Research bought nothing, but the wallet's November settlements can still pay for its September purchases.
  const november = await call(router, 'GET', `/workspaces/${workspaceId}/statements/2026-11`, admin()) as PurchaseStatement
  assert.equal(november.sharedWallet, 1)
  assert.ok(!november.suppliers.some((supplier) => supplier.peerId === `0x${SELLER_C}`))
})

test('a delegated seller paid at its seller contract is listed once, its settlements under the peer bought from', async () => {
  const OPERATOR = '6d'.repeat(20)
  const CONTRACT = '7e'.repeat(20)
  const channelId = `0x${'d1'.repeat(32)}`
  const june = Date.UTC(2026, 5, 10)
  spend(OPERATOR, 'claude-model', 2_500_000, 'delegated-1', june, { input: 10, cached: 0, output: 5 })
  channels = [{ channelId, peerId: `0x${OPERATOR}`, seller: `0x${CONTRACT}`, status: 'settled' }]
  const router = new ConsoleRouter()
  registerWalletRoutes(router, fakeDeps(store, () => now), {
    buyer: buyer.client, requireWorkspaceAccess: fakeRequireWorkspaceAccess, walletAddress: async () => WALLET, resolveChain: async () => CHAIN,
    statements: {
      fetchSettlements: async () => ({
        settlements: [{ seller: `0x${CONTRACT}`, channelId, txHash: `0x${'d2'.repeat(32)}`, time: june + 1000, amountUsdc: 2_500_000 }],
        indexed: [{ chainId: CHAIN.evmChainId, at: indexedAt }],
      }),
      peers: async () => new Map([[OPERATOR, { name: 'Proxy Seller', verificationLinks: [] }]]),
    },
  })
  // Months after June: the week's wait for the explorer is over, but a failed channels read still keeps it a draft.
  channelsDown = true
  const unread = await call(router, 'GET', `/workspaces/${workspaceId}/statements/2026-06`, admin()) as PurchaseStatement
  channelsDown = false
  assert.equal(unread.status, 'open')
  assert.equal(store.getStatement(workspaceId, '2026-06'), null)

  now += 60_000 // past the failed read's retry wait
  const statement = await call(router, 'GET', `/workspaces/${workspaceId}/statements/2026-06`, admin()) as PurchaseStatement
  channels = []
  assert.equal(statement.status, 'final', 'issued with its settlements once the channels are read')
  assert.deepEqual(statement.suppliers.map((supplier) => [supplier.peerId, supplier.name, supplier.total, supplier.settlements?.length]), [[`0x${OPERATOR}`, 'Proxy Seller', '2.500000', 1]])
  assert.ok(buyer.requests.some((req) => req.url === '/_antseed/channels?all=1&identity=default'))
})

test('a week after the month, a statement the explorer still cannot list settlements for is issued without them', async () => {
  const path = `/workspaces/${workspaceId}/statements/2026-08`
  now = Date.UTC(2026, 8, 1) + 6 * 24 * 60 * 60 * 1000
  explorerDown = true
  assert.equal((await call(setup(), 'GET', path, admin()) as PurchaseStatement).status, 'open', 'within the week it waits for the explorer')
  now = Date.UTC(2026, 8, 1) + 7 * 24 * 60 * 60 * 1000
  const issued = await call(setup(), 'GET', path, admin()) as PurchaseStatement
  explorerDown = false
  assert.equal(issued.status, 'final')
  assert.equal(issued.settlementsSource, null, 'marked as not read from the explorer')
  assert.ok(issued.suppliers.every((supplier) => supplier.settlements === null))
  const later = await call(setup(), 'GET', path, admin()) as PurchaseStatement
  assert.equal(later.settlementsSource, null, 'kept as issued once the explorer answers again')
})

/** An explorer that answers when the returned function is called. */
function holdExplorer(): () => Promise<void> {
  let open!: () => void
  explorerGate = new Promise((resolve) => { open = resolve })
  return async () => {
    open()
    explorerGate = null
    // The cache records the answer once the read's continuations have run.
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test('a statement does not wait for a slow explorer: a draft without settlements at once, never issued, then the settlements once read', async () => {
  const router = setup()
  const path = `/workspaces/${workspaceId}/statements/2026-05`
  store.setBillingProfile(workspaceId, PROFILE)
  now = Date.UTC(2026, 5, 3)
  explorerMonth = [Date.UTC(2026, 4, 1), Date.UTC(2026, 5, 1)]
  const answer = holdExplorer()
  try {
    const waiting = await call(router, 'GET', path, admin()) as PurchaseStatement
    assert.equal(waiting.status, 'open', 'not issued while its settlements are loading, though the month is over')
    assert.equal(waiting.settlementsPending, true)
    assert.equal(waiting.settlementsSource, null)
    assert.ok(waiting.suppliers.every((supplier) => supplier.settlements === null))
    assert.equal(store.getStatement(workspaceId, '2026-05'), null)
    // The read went on; the next view finds it.
    await answer()
    const read = await call(router, 'GET', path, admin()) as PurchaseStatement
    assert.equal(read.status, 'final')
    assert.equal(read.settlementsPending, undefined)
    assert.equal(read.settlementsSource, 'https://explorer.test')
    assert.ok(read.suppliers.some((supplier) => supplier.settlements?.length))
  } finally {
    explorerMonth = [OCT, NOV]
    explorerGate = null
  }
})

test('a settlement list that expires while the statement is built is shown as loading, never issued', async () => {
  const router = setup()
  const path = `/workspaces/${workspaceId}/statements/2026-04`
  const readAt = Date.UTC(2026, 4, 3)
  explorerMonth = [Date.UTC(2026, 3, 1), Date.UTC(2026, 4, 1)]
  store.deleteBillingProfile(workspaceId)
  try {
    now = readAt
    assert.equal((await call(router, 'GET', path, admin()) as PurchaseStatement).status, 'open', 'a draft without billing details; its list is cached')
    store.setBillingProfile(workspaceId, PROFILE)
    // The route starts a moment before the list's TTL ends and reads it a moment after.
    now = readAt + 5 * 60 * 1000 - 1
    resolvingWallet = () => { now += 2 }
    const answer = holdExplorer()
    const expiring = await call(router, 'GET', path, admin()) as PurchaseStatement
    resolvingWallet = null
    assert.equal(expiring.status, 'open')
    assert.equal(expiring.settlementsPending, true)
    assert.equal(store.getStatement(workspaceId, '2026-04'), null)
    await answer()
    assert.equal((await call(router, 'GET', path, admin()) as PurchaseStatement).status, 'final', 'issued from the refreshed list')
  } finally {
    explorerMonth = [OCT, NOV]
    explorerGate = null
    resolvingWallet = null
  }
})

test('a deposit check that takes long holds neither the statement nor its settlements, and its deposit appears once checked', async () => {
  const router = setup()
  const path = `/workspaces/${workspaceId}/statements/2026-03`
  store.setBillingProfile(workspaceId, PROFILE)
  now = Date.UTC(2026, 3, 3)
  explorerMonth = [Date.UTC(2026, 2, 1), Date.UTC(2026, 3, 1)]
  const recorded = history
  history = [SLOW_DEPOSIT]
  const historyReads = () => buyer.requests.filter((req) => req.url.startsWith('/_antseed/deposits/history')).length
  const readsBefore = historyReads()
  let releaseDeposits!: () => void
  depositGate = new Promise((resolve) => { releaseDeposits = resolve })
  const answer = holdExplorer()
  try {
    const waiting = await call(router, 'GET', path, admin()) as PurchaseStatement
    assert.equal(waiting.settlementsPending, true)
    assert.equal(waiting.fundingPending, true)
    await answer()
    // The console's next poll: the settlements are read, the deposit check still runs (joined, not started again).
    const read = await call(router, 'GET', path, admin()) as PurchaseStatement
    assert.equal(read.settlementsPending, undefined)
    assert.equal(read.status, 'final', 'funding is read again on every view: it does not hold the statement back')
    assert.equal(read.fundingPending, true)
    assert.deepEqual(read.funding.deposits, [])
    // The check finishes; the next poll shows its deposit, from the store, without another check.
    releaseDeposits()
    let checked = read
    for (let poll = 0; poll < 50 && checked.fundingPending; poll += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      checked = await call(router, 'GET', path, admin()) as PurchaseStatement
    }
    assert.equal(checked.fundingPending, undefined)
    assert.deepEqual(checked.funding.deposits.map((deposit) => deposit.txHash), [SLOW_DEPOSIT])
    assert.equal(historyReads() - readsBefore, 1, 'one deposit check for all three views')
  } finally {
    releaseDeposits()
    depositGate = null
    history = recorded
    explorerMonth = [OCT, NOV]
    explorerGate = null
  }
})

test('a deposit backlog larger than one check goes on with the next view, without waiting out the rest between checks', async () => {
  const router = setup()
  const path = `/workspaces/${workspaceId}/statements/2026-02`
  now = Date.UTC(2026, 1, 10)
  explorerMonth = [Date.UTC(2026, 1, 1), Date.UTC(2026, 2, 1)]
  const recorded = history
  // One more than a check takes (none of them a deposit of this workspace).
  history = Array.from({ length: 51 }, (_, index) => `0x${index.toString(16).padStart(64, 'd')}`)
  const historyReads = () => buyer.requests.filter((req) => req.url.startsWith('/_antseed/deposits/history')).length
  try {
    const before = historyReads()
    await call(router, 'GET', path, admin())
    await call(router, 'GET', path, admin())
    assert.equal(historyReads() - before, 2, 'the second view checks the rest')
    await call(router, 'GET', path, admin())
    assert.equal(historyReads() - before, 2, 'nothing left: the third view rests')
  } finally {
    history = recorded
    explorerMonth = [OCT, NOV]
  }
})

test('periods: malformed is a 400, a month not started yet a 404', async () => {
  const router = setup()
  await rejectsWith(call(router, 'GET', `/workspaces/${workspaceId}/statements/2026-13`, admin()), 400, 'invalid_period')
  await rejectsWith(call(router, 'GET', `/workspaces/${workspaceId}/statements/2099-01`, admin()), 404, 'not_found')
})
