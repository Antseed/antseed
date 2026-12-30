import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test, type TestContext } from 'node:test'
import { Interface, Wallet, toQuantity, verifyMessage, verifyTypedData } from 'ethers'
import { makeDepositsDomain, SET_OPERATOR_TYPES } from '@antseed/node'
import type { AntsChainConfig, RewardsView } from '@antseed/ants'
import { resetSharedChainProviders } from '../../../proxy/chain-rpc.js'
import { ConsoleError, ConsoleRouter, type Principal } from '../router.js'
import type { Channel, ChainInfo, DepositWatch, Rewards, Wallet as ConsoleWallet } from '../types.js'
import {
  call,
  fakeDeps,
  fakeRequireWorkspaceAccess,
  memberPrincipal,
  rejectsWith,
  startFakeBuyer,
  lastRequest,
  type FakeBuyer,
} from './network-test-helpers.js'
import { registerWalletRoutes, type WalletRouteOverrides } from './wallet.js'
import { buildCardLink, cardAmountString, cardLinkMessage, DEFAULT_ANTSEED_PAY_URL } from './wallet-card-link.js'
import type { ChannelChainState } from '../../channel-chain-reader.js'
import { applyChannelChainState, baseUnitsToUsdc, chainInfo, decimalUsdc, mapBalances, mapChannel, mapDepositWatch } from './wallet-mapping.js'

// Obvious fakes: fixed test keys and peer ids, never real ones.
const DEFAULT_WALLET = new Wallet(`0x${'11'.repeat(32)}`)
const TEAM_WALLET = new Wallet(`0x${'22'.repeat(32)}`)
const PEER_A = 'aa'.repeat(20)
const OPERATOR = `0x${'0b'.repeat(20)}`

/**
 * Verbatim copy of the desktop's link construction as it was before both
 * moved to the shared `@antseed/payments/card-link` builder
 * (`payments:open-card-provider`), kept as the frozen reference the shared
 * builder must match byte for byte.
 */
async function desktopReferenceLink(providerUrl: string, providerId: string, identity: { wallet: Wallet }, amountUsdc: string): Promise<string> {
  const payPageProvider = (id: string): 'crossmint' | 'stripe' | null => id === 'antseed-pay' ? 'crossmint' : id === 'antseed-pay-stripe' ? 'stripe' : null
  const amount = Number(amountUsdc)
  const hasAmount = Number.isFinite(amount) && amount > 0
  let template = providerUrl.split('{address}').join(identity.wallet.address)
  if (hasAmount) template = template.split('{amount}').join(String(amount))
  const parsed = new URL(template)
  const payPage = payPageProvider(providerId)
  if (payPage) {
    const cur = 'USD'
    const amountStr = hasAmount ? String(amount) : ''
    const message = [
      'AntSeed Pay',
      `address: ${identity.wallet.address.toLowerCase()}`,
      `currency: ${cur}`,
      `amount: ${amountStr}`,
    ].join('\n')
    parsed.searchParams.set('address', identity.wallet.address)
    parsed.searchParams.set('cur', cur)
    if (amountStr) parsed.searchParams.set('amount', amountStr)
    parsed.searchParams.set('sig', await identity.wallet.signMessage(message))
    parsed.searchParams.set('provider', payPage)
  }
  return parsed.toString()
}

const WORKSPACES: Record<string, { id: string; buyerIdentity: string; walletAddress: string | null }> = {
  ws_default: { id: 'ws_default', buyerIdentity: 'default', walletAddress: DEFAULT_WALLET.address },
  ws_team: { id: 'ws_team', buyerIdentity: 'team-a', walletAddress: TEAM_WALLET.address },
}
const MEMBERS: Record<string, { id: string; label: string; orgRole: 'owner' | 'admin' | 'member'; status: 'active' }> = {
  m_member: { id: 'm_member', label: 'Member', orgRole: 'member', status: 'active' },
  m_admin: { id: 'm_admin', label: 'Workspace admin', orgRole: 'member', status: 'active' },
  m_outsider: { id: 'm_outsider', label: 'Outsider', orgRole: 'member', status: 'active' },
  m_orgadmin: { id: 'm_orgadmin', label: 'Org admin', orgRole: 'admin', status: 'active' },
  m_owner: { id: 'm_owner', label: 'Owner', orgRole: 'owner', status: 'active' },
}
const audits: Array<{ action: string; details?: Record<string, unknown> }> = []
const store = {
  getWorkspace: (id: string) => WORKSPACES[id] ?? null,
  getMember: (id: string) => MEMBERS[id] ?? null,
  getKey: () => null,
  getAdminToken: () => null,
  recordAudit: (entry: { action: string; details?: Record<string, unknown> }) => { audits.push(entry) },
  setWalletAddress: (buyerIdentity: string, address: string | null) => { cacheWrites.push({ buyerIdentity, address }) },
}
const cacheWrites: Array<{ buyerIdentity: string; address: string | null }> = []

const member = memberPrincipal('m_member', { ws_default: 'member', ws_team: 'member' })
const wsAdmin = memberPrincipal('m_admin', { ws_default: 'admin', ws_team: 'admin' })
const outsider = memberPrincipal('m_outsider', {})
const orgAdmin = memberPrincipal('m_orgadmin', {}, 'admin')
const owner = memberPrincipal('m_owner', {}, 'owner')

let buyer: FakeBuyer
let closeResult: Record<string, unknown> = { version: 1, channelId: '0xchannel', status: 'closed' }

before(async () => {
  buyer = await startFakeBuyer({
    'GET /_antseed/balances': (req) => {
      const identity = new URL(req.url, 'http://x').searchParams.get('identity')
      const wallet = identity === 'team-a' ? TEAM_WALLET : DEFAULT_WALLET
      return { body: { address: wallet.address, available: '12.5', reserved: '1.25', walletUsdc: '0', creditLimit: '100', operator: OPERATOR } }
    },
    'GET /_antseed/deposits/status': () => ({
      body: {
        ok: true,
        watcher: true,
        reason: null,
        status: { mode: 'idle', address: DEFAULT_WALLET.address, usdcBalance: '0', sweepInFlight: false, lastEvent: { seq: 1, phase: 'credited', txHash: '0xfeed', at: 1 } },
      },
    }),
    'POST /_antseed/deposits/watch': (req) => ({
      body: { ok: true, status: { mode: (req.body as { mode: string }).mode, address: DEFAULT_WALLET.address, usdcBalance: '0', sweepInFlight: false, lastEvent: null } },
    }),
    'GET /_antseed/channels': () => ({
      body: {
        ok: true,
        channels: [
          { channelId: '0xchannel', peerId: PEER_A, seller: OPERATOR, reserveCeiling: '5000000', cumulativeSigned: '1250000', reservedAt: 1_700_000_000_000, deadline: 1_600_000_000, status: 'active', sellerDisplayName: ' Fake Seller ', cooperativeCloseSupported: true },
          { channelId: '0xold', peerId: PEER_A, reserveCeiling: null, cumulativeSigned: '42', reservedAt: 0, deadline: 1_700_000_900, status: 'settled', sellerDisplayName: null, cooperativeCloseSupported: true },
          { peerId: PEER_A },
        ],
      },
    }),
    'POST /_antseed/channels/close': () => ({ body: { ok: true, result: closeResult } }),
  })
})

after(async () => {
  await buyer.close()
})

function setup(extra: WalletRouteOverrides = {}, now: () => number = () => 1_700_000_000_000): ConsoleRouter {
  const router = new ConsoleRouter()
  registerWalletRoutes(router, fakeDeps(store, now), {
    buyer: buyer.client,
    requireWorkspaceAccess: fakeRequireWorkspaceAccess,
    loadWallet: async (name) => (name === 'default' ? DEFAULT_WALLET : name === 'team-a' ? TEAM_WALLET : null),
    walletAddress: async (name) => (name === 'default' ? DEFAULT_WALLET.address : name === 'team-a' ? TEAM_WALLET.address : null),
    payBaseUrl: () => DEFAULT_ANTSEED_PAY_URL,
    resolveChain: async () => CHAIN,
    readChannelStates: async () => new Map(),
    ...extra,
  })
  return router
}

// ── Card link ────────────────────────────────────────────────────────────

test('card link message is the pay page wire format', () => {
  assert.equal(
    cardLinkMessage('0xAbCdEf0000000000000000000000000000000001', '10.5'),
    'AntSeed Pay\naddress: 0xabcdef0000000000000000000000000000000001\ncurrency: USD\namount: 10.5',
  )
})

test('card link is byte-identical to the desktop link for both providers', async () => {
  for (const [provider, providerId] of [['crossmint', 'antseed-pay'], ['stripe', 'antseed-pay-stripe']] as const) {
    for (const amount of ['10', '10.50', '25', '1.5']) {
      for (const base of [DEFAULT_ANTSEED_PAY_URL, 'http://localhost:3120/', 'https://pay.example.test/checkout?ref=gateway']) {
        const ours = await buildCardLink({ baseUrl: base, wallet: DEFAULT_WALLET, amountUsd: amount, provider })
        const desktop = await desktopReferenceLink(base, providerId, { wallet: DEFAULT_WALLET }, amount)
        assert.equal(ours, desktop, `${provider} ${amount} ${base}`)
      }
    }
  }
})

test('card link signature recovers to the workspace wallet', async () => {
  const url = new URL(await buildCardLink({ baseUrl: DEFAULT_ANTSEED_PAY_URL, wallet: TEAM_WALLET, amountUsd: 20, provider: 'crossmint' }))
  assert.equal(url.searchParams.get('address'), TEAM_WALLET.address)
  assert.equal(url.searchParams.get('amount'), '20')
  const signer = verifyMessage(cardLinkMessage(TEAM_WALLET.address, '20'), url.searchParams.get('sig')!)
  assert.equal(signer, TEAM_WALLET.address)
})

test('card amount bounds', () => {
  assert.equal(cardAmountString('10.50'), '10.5')
  assert.equal(cardAmountString(1), '1')
  assert.equal(cardAmountString(200), '200')
  assert.equal(cardAmountString('199.99'), '199.99')
  assert.equal(cardAmountString('12.34'), '12.34')
  assert.equal(cardAmountString('12.340'), '12.34')
  for (const bad of [0, -5, 0.5, 200.01, 201, 10_000, 'abc', '', null, undefined, Number.NaN, Number.POSITIVE_INFINITY, 10.1234567, '10.125']) {
    assert.throws(() => cardAmountString(bad), Error, String(bad))
  }
})

test('card link refuses plain http to a non-loopback host', async () => {
  await assert.rejects(buildCardLink({ baseUrl: 'http://pay.example.test/', wallet: DEFAULT_WALLET, amountUsd: 10, provider: 'crossmint' }), /https/)
})

test('POST card-link signs with the workspace identity', async () => {
  const router = setup()
  const { url } = await call(router, 'POST', '/workspaces/ws_team/wallet/card-link', member, { amountUsd: 25, provider: 'stripe' }) as { url: string }
  assert.equal(url, await desktopReferenceLink(DEFAULT_ANTSEED_PAY_URL, 'antseed-pay-stripe', { wallet: TEAM_WALLET }, '25'))
})

test('POST card-link validates input and access', async () => {
  const router = setup()
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/wallet/card-link', member, { amountUsd: 0.25, provider: 'crossmint' }), 400, 'invalid_amount')
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/wallet/card-link', member, { amountUsd: 10.1234567, provider: 'crossmint' }), 400, 'invalid_amount')
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/wallet/card-link', member, { amountUsd: 10, provider: 'paypal' }), 400, 'invalid_provider')
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/wallet/card-link', outsider, { amountUsd: 10, provider: 'crossmint' }), 403)
  const noKey = setup({ loadWallet: async () => null })
  await rejectsWith(call(noKey, 'POST', '/workspaces/ws_team/wallet/card-link', member, { amountUsd: 10, provider: 'crossmint' }), 409, 'wallet_unavailable')
  const locked = setup({ loadWallet: async () => { throw new Error('encrypted by Antseed Desktop') } })
  await rejectsWith(call(locked, 'POST', '/workspaces/ws_default/wallet/card-link', member, { amountUsd: 10, provider: 'crossmint' }), 409, 'wallet_unavailable')
})

// ── Balances & deposit watcher ───────────────────────────────────────────

test('balance mapping normalizes decimals and drops a zero operator', () => {
  assert.equal(decimalUsdc('12.5'), '12.500000')
  assert.equal(decimalUsdc(3), '3.000000')
  assert.equal(decimalUsdc('0.1234567'), '0.123456')
  assert.equal(decimalUsdc('garbage'), '0.000000')
  assert.equal(baseUnitsToUsdc('1500000'), '1.500000')
  assert.equal(baseUnitsToUsdc('123456789012345678901'), '123456789012345.678901')
  const mapped = mapBalances({ address: DEFAULT_WALLET.address, available: '1', reserved: 0, lastActivityAt: 9, walletUsdc: '2.25', creditLimit: null, operator: `0x${'0'.repeat(40)}` })
  assert.deepEqual(mapped, { address: DEFAULT_WALLET.address, available: '1.000000', reserved: '0.000000', lastActivityAt: 9, walletUsdc: '2.250000', creditLimit: null, operator: null })
})

test('deposit watch mapping', () => {
  assert.deepEqual(mapDepositWatch({ watcher: false, reason: 'payments-disabled', status: null }, DEFAULT_WALLET.address), { mode: 'off', status: 'payments-disabled', lastTxHash: null, event: null })
  const active = { watcher: true, status: { mode: 'active', address: DEFAULT_WALLET.address, sweepInFlight: true, lastEvent: null } }
  assert.deepEqual(mapDepositWatch(active, DEFAULT_WALLET.address.toLowerCase()), { mode: 'active', status: 'sweeping', lastTxHash: null, event: null })
  const received = { watcher: true, status: { mode: 'active', address: DEFAULT_WALLET.address, sweepInFlight: false, lastEvent: { seq: 4, phase: 'received', amountBaseUnits: '25000000', at: 9 } } }
  assert.deepEqual(mapDepositWatch(received, DEFAULT_WALLET.address).event, { seq: 4, phase: 'received', amount: '25.000000', txHash: null, error: null, at: 9 })
  assert.equal(mapDepositWatch(active, TEAM_WALLET.address).status, 'not-watched')
})

test('GET wallet merges balances and the deposit watcher', async () => {
  const router = setup()
  const wallet = await call(router, 'GET', '/workspaces/ws_default/wallet', member) as ConsoleWallet
  assert.deepEqual(wallet, {
    buyerIdentity: 'default',
    address: DEFAULT_WALLET.address,
    available: '12.500000',
    reserved: '1.250000',
    walletUsdc: '0.000000',
    creditLimit: '100.000000',
    operator: OPERATOR,
    deposit: { mode: 'background', status: 'credited', lastTxHash: '0xfeed', event: { seq: 1, phase: 'credited', amount: null, txHash: '0xfeed', error: null, at: 1 } },
  })
  const team = await call(router, 'GET', '/workspaces/ws_team/wallet', member) as ConsoleWallet
  assert.equal(team.address, TEAM_WALLET.address)
  assert.deepEqual(team.deposit, { mode: 'off', status: 'not-watched', lastTxHash: null, event: null })
  assert.ok(buyer.requests.some((req) => req.url === '/_antseed/balances?identity=team-a'))
})

test('GET wallet checks workspace access and existence', async () => {
  const router = setup()
  await rejectsWith(call(router, 'GET', '/workspaces/ws_team/wallet', outsider), 403)
  await rejectsWith(call(router, 'GET', '/workspaces/ws_team/wallet', null), 401)
  await rejectsWith(call(router, 'GET', '/workspaces/ws_missing/wallet', memberPrincipal('m_owner', {}, 'owner')), 404, 'not_found')
})

test('GET wallet reports an unreachable buyer', async () => {
  const router = setup({ buyer: async () => { throw new Error('ECONNREFUSED') } })
  await rejectsWith(call(router, 'GET', '/workspaces/ws_default/wallet', member), 502, 'buyer_unreachable')
})

test('POST wallet/watch drives the default watcher and refuses other wallets', async () => {
  const router = setup()
  const watch = await call(router, 'POST', '/workspaces/ws_default/wallet/watch', member, { mode: 'active' }) as DepositWatch
  assert.deepEqual(watch, { mode: 'active', status: 'watching', lastTxHash: null, event: null })
  const sent = lastRequest(buyer, (url) => url === '/_antseed/deposits/watch')
  assert.deepEqual(sent?.body, { mode: 'active', identity: 'default' })
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/wallet/watch', member, { mode: 'active' }), 409, 'watch_unavailable')
  await rejectsWith(call(router, 'POST', '/workspaces/ws_default/wallet/watch', member, { mode: 'turbo' }), 400, 'invalid_mode')
  await rejectsWith(call(router, 'POST', '/workspaces/ws_default/wallet/watch', outsider, { mode: 'active' }), 403)
})

/** The channel list and its headers. */
const listChannels = async (router: ConsoleRouter, path: string) =>
  await call(router, 'GET', path, member) as { body: Channel[]; headers?: Record<string, string> }

// ── Channels ─────────────────────────────────────────────────────────────

test('channel mapping', () => {
  assert.equal(mapChannel({ peerId: PEER_A }), null)
  const mapped = mapChannel({ sessionId: '0xs', sellerPeerId: PEER_A, latestCumulativeAmount: '10', status: 'open', cooperativeCloseSupported: true })
  assert.deepEqual(mapped, { channelId: '0xs', peerId: PEER_A, sellerName: null, status: 'open', reserved: '0.000000', spent: '0.000010', openedAt: null, canCooperativeClose: true, closeRequestedAt: null, settled: null })
  // A row the buyer is no longer using cannot be closed by the seller.
  assert.equal(mapChannel({ channelId: '0xs', peerId: PEER_A, status: 'active', cooperativeCloseSupported: true, live: false })?.canCooperativeClose, false)
  assert.equal(mapChannel({ channelId: '0xs', peerId: PEER_A, status: 'active', cooperativeCloseSupported: true, live: true })?.canCooperativeClose, true)
})

test('GET channels passes all=1 and the identity', async () => {
  const router = setup()
  const channels = (await listChannels(router, '/workspaces/ws_team/channels?all=1')).body
  assert.ok(buyer.requests.some((req) => req.url === '/_antseed/channels?all=1&identity=team-a'))
  assert.deepEqual(channels, [
    { channelId: '0xchannel', peerId: PEER_A, sellerName: 'Fake Seller', status: 'active', reserved: '5.000000', spent: '1.250000', openedAt: 1_700_000_000_000, canCooperativeClose: true, closeRequestedAt: null, settled: null },
    { channelId: '0xold', peerId: PEER_A, sellerName: null, status: 'settled', reserved: '0.000000', spent: '0.000042', openedAt: null, canCooperativeClose: false, closeRequestedAt: null, settled: null },
  ])
  await listChannels(router, '/workspaces/ws_default/channels')
  // Retired rows are asked for too: the chain can still hold their reserve.
  assert.ok(buyer.requests.some((req) => req.url === '/_antseed/channels?all=1&identity=default'))
  await rejectsWith(call(router, 'GET', '/workspaces/ws_team/channels', outsider), 403)
})

test('GET channels takes status and reserve from the chain over the buyer store', async () => {
  const reads: string[][] = []
  const router = setup({
    readChannelStates: async (_chain, ids) => {
      reads.push(ids)
      return new Map([['0xchannel', { status: 2, deposit: 5_000_000n, settled: 1_000_000n, closeRequestedAt: 0n }]])
    },
  })
  // Settled on-chain: gone from the open view, listed as settled with all=1.
  assert.deepEqual((await listChannels(router, '/workspaces/ws_team/channels')).body, [])
  const all = (await listChannels(router, '/workspaces/ws_team/channels?all=1')).body
  assert.deepEqual(all[0], { channelId: '0xchannel', peerId: PEER_A, sellerName: 'Fake Seller', status: 'settled', reserved: '0.000000', spent: '1.250000', openedAt: 1_700_000_000_000, canCooperativeClose: false, closeRequestedAt: null, settled: '1.000000' })
  // The retired row is read too, and the read is remembered.
  assert.deepEqual(reads, [['0xchannel', '0xold']])
})

test('GET channels shows the on-chain deposit, and keeps the buyer rows when the chain fails', async () => {
  const live = setup({ readChannelStates: async () => new Map([['0xchannel', { status: 1, deposit: 2_000_000n, settled: 0n, closeRequestedAt: 0n }]]) })
  const [open] = (await listChannels(live, '/workspaces/ws_team/channels')).body
  assert.equal(open?.reserved, '2.000000')
  assert.equal(open?.canCooperativeClose, true)
  const down = setup({ readChannelStates: async () => { throw new Error('rpc down') } })
  const [kept] = (await listChannels(down, '/workspaces/ws_team/channels')).body
  assert.equal(kept?.status, 'active')
  assert.equal(kept?.reserved, '5.000000')
})

test('GET channels lists a channel the buyer retired while the chain holds it open, closable on chain (#1463)', async () => {
  let now = 1_700_000_000_000
  const states = new Map<string, ChannelChainState>([
    ['0xchannel', { status: 1, deposit: 5_000_000n, settled: 0n, closeRequestedAt: 0n }],
    ['0xold', { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n, contract: OPERATOR }],
  ])
  const router = setup({ readChannelStates: async () => states }, () => now)
  const open = (await listChannels(router, '/workspaces/ws_team/channels')).body
  // No cooperative close: the seller already dropped the session. The exit goes to the contract it was read on.
  assert.deepEqual(open.map((channel) => [channel.channelId, channel.status, channel.reserved, channel.canCooperativeClose, channel.contract]),
    [['0xchannel', 'active', '5.000000', true, undefined], ['0xold', 'active', '1.000000', false, OPERATOR]])
  states.set('0xold', { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 1_600_000_000n })
  now += 1_000
  const after = (await listChannels(router, '/workspaces/ws_team/channels?fresh=1')).body
  assert.equal(after[1]?.status, 'withdrawable')
})

test('GET channels says in a header when a retired channel can still get its reserve, and lists it once it has', async () => {
  let now = 1_700_000_000_000
  let status = 0
  const router = setup({ readChannelStates: async (_chain, ids) => new Map(ids.map((id) => [id, { status, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n }])) }, () => now)
  const list = async () => {
    const { body, headers } = await listChannels(router, '/workspaces/ws_team/channels')
    return [body.some((channel) => channel.channelId === '0xold'), headers]
  }
  assert.deepEqual(await list(), [false, { 'x-antseed-channels-landing': '1' }])
  status = 1
  now += 30_001
  // The read did not say what the wallet had then.
  assert.deepEqual(await list(), [true, { 'x-antseed-channels-balance': 'unknown' }])
})

test('GET channels says in a header when the chain has not answered for all of them, and shows the rest', async () => {
  const states = new Map<string, ChannelChainState>()
  let now = 1_700_000_000_000
  const open = { status: 1, deposit: 1_000_000n, settled: 250_000n, closeRequestedAt: 0n }
  const router = setup({ readChannelStates: async () => new Map(states) }, () => now)
  const list = async () => {
    const response = await listChannels(router, '/workspaces/ws_default/channels')
    return [response.body.map((channel) => channel.channelId), response.headers?.['x-antseed-channels-unconfirmed']]
  }
  // The wallet is read before or after the list: it reads no channels, so it cannot use up the answer.
  await call(router, 'GET', '/workspaces/ws_default/wallet', member)
  assert.deepEqual(await list(), [['0xchannel'], '1'])
  await call(router, 'GET', '/workspaces/ws_default/wallet', member)
  // One channel keeps failing; the one that recovers is listed all the same.
  states.set('0xold', open)
  now += 31_000
  assert.deepEqual(await list(), [['0xchannel', '0xold'], '1'])
  states.set('0xchannel', open)
  now += 31_000
  assert.deepEqual(await list(), [['0xchannel', '0xold'], undefined])
  // The chain goes away: the last figures stay, marked again.
  states.clear()
  now += 31_000
  assert.deepEqual(await list(), [['0xchannel', '0xold'], '1'])
})

test('GET channels shows a channel the buyer saw close as closed though the chain cannot be read just then', async () => {
  const row: Record<string, unknown> = { channelId: '0xc', peerId: PEER_A, status: 'active', cumulativeSigned: '900000', settledAmount: null }
  const states = new Map<string, ChannelChainState>([['0xc', { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n }]])
  const router = setup({ buyer: async () => new Response(JSON.stringify({ channels: [row] })), readChannelStates: async () => new Map(states) })
  const statuses = async () => (await listChannels(router, '/workspaces/ws_team/channels?all=1')).body.map((channel) => [channel.status, channel.reserved])
  assert.deepEqual(await statuses(), [['active', '1.000000']])
  Object.assign(row, { status: 'settled', settledAmount: '900000' })
  states.clear()
  assert.deepEqual(await statuses(), [['settled', '0.000000']])
})

test('GET channels shows no reserve that never landed once its deadline passed, and the channel if it turns up late', async () => {
  let now = 1_700_000_120_000
  let state: ChannelChainState = { status: 0, deposit: 0n, settled: 0n, closeRequestedAt: 0n }
  const row = { channelId: '0xc', peerId: PEER_A, status: 'active', reserveCeiling: '1000000', cumulativeSigned: '0', deadline: 1_700_000_000 }
  const router = setup({ buyer: async () => new Response(JSON.stringify({ channels: [row] })), readChannelStates: async () => new Map([['0xc', state]]) }, () => now)
  const list = async () => {
    const { body, headers } = await listChannels(router, '/workspaces/ws_team/channels')
    return [body.map((channel) => [channel.status, channel.reserved]), headers]
  }
  assert.deepEqual(await list(), [[], { 'x-antseed-channels-landing': '1' }])
  state = { ...state, status: 1, deposit: 1_000_000n }
  now += 30_001
  assert.deepEqual(await list(), [[['active', '1.000000']], { 'x-antseed-channels-balance': 'unknown' }])
})

/** A chain whose latest block, and what each channel but the `closed` one holds, the test sets. Each block's hash is `hashes[number]`. */
async function startChain(context: TestContext, latest: { number: number; time: number; settled: bigint; deposit: bigint; closed?: string }) {
  const abi = new Interface([
    'function registry() view returns (address)',
    'function channels() view returns (address)',
    'function getBuyerBalance(address) view returns (uint256, uint256, uint256)',
    'function channels(bytes32) view returns (address, address, uint128, uint128, bytes32, uint256, uint256, uint256, uint8)',
    'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[])',
    'function getCurrentBlockTimestamp() view returns (uint256)',
    'function getBlockNumber() view returns (uint256)',
    'function getLastBlockHash() view returns (bytes32)',
  ])
  const state = { latest, hashes: {} as Record<number, string>, blocksFail: false, byHashFails: false }
  const hashOf = (number: number): string => state.hashes[number] ?? `0x${number.toString(16).padStart(64, 'a')}`
  const answer = (data: string): string => {
    const { name, inputs } = abi.parseTransaction({ data })!.fragment
    if (name === 'aggregate3') return abi.encodeFunctionResult(name, [[...abi.decodeFunctionData(name, data)[0] as Array<{ callData: string }>].map(({ callData }) => [true, answer(callData)])])
    const { number, time, settled, deposit, closed } = state.latest
    if (name === 'channels' && inputs.length > 0) return abi.encodeFunctionResult('channels(bytes32)', [OPERATOR, OPERATOR, deposit, settled, `0x${'00'.repeat(32)}`, 0n, 0n, 0n, abi.decodeFunctionData('channels(bytes32)', data)[0] === closed ? 2 : 1])
    const values: Record<string, unknown[]> = { getBuyerBalance: [2_000_000n, 1_000_000n, 1_000n], getCurrentBlockTimestamp: [time], getBlockNumber: [number], getLastBlockHash: [hashOf(number - 1)] }
    return abi.encodeFunctionResult(name === 'channels' ? 'channels()' : name, values[name] ?? [OPERATOR])
  }
  const server = createServer(async (req, res) => {
    const { id, method, params } = JSON.parse(Buffer.concat(await req.toArray()).toString('utf8')) as { id: number; method: string; params: [unknown, string?] }
    const reply = (): object => {
      if (method === 'eth_chainId') return { result: '0x2105' }
      if (method === 'eth_getCode') return { result: '0x01' }
      if (method === 'eth_call') {
        // Asked by hash, only that very block answers.
        if (params[1] !== 'latest' && (state.byHashFails || params[1] !== hashOf(state.latest.number))) return { error: { code: -32000, message: 'header not found' } }
        return { result: answer((params[0] as { data: string }).data) }
      }
      const number = Number(params[0])
      if (state.blocksFail || number > state.latest.number) return { result: null }
      const word = `0x${'00'.repeat(32)}`
      return { result: { number: toQuantity(number), hash: hashOf(number), parentHash: hashOf(number - 1), timestamp: toQuantity(state.latest.time), nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1', gasUsed: '0x0', miner: OPERATOR, extraData: '0x', baseFeePerGas: '0x1', stateRoot: word, receiptsRoot: word, transactions: [] } }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...reply() }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  resetSharedChainProviders()
  context.after(() => { resetSharedChainProviders(); server.close(); server.closeAllConnections() })
  return { state, chain: { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, depositsContractAddress: OPERATOR } as AntsChainConfig }
}

test('GET channels names the balance its list goes with only while the block it was read at is in the chain', async (context) => {
  // A block's replacement can hold the same balance, changed at the same time, with more of it settled.
  const first = { settled: 0n, deposit: 1_000_000n }
  const replacement = { settled: 900_000n, deposit: 1_900_000n }
  // Read one block after the last change, and in the very block of it.
  for (const [number, time] of [[101, 1_002], [100, 1_000]] as const) {
    const { state, chain } = await startChain(context, { number, time, ...first })
    let now = 1_700_000_000_000
    const row = { channelId: `0x${'0c'.repeat(32)}`, peerId: PEER_A, seller: OPERATOR, status: 'active', cumulativeSigned: '900000', deadline: 1_800_000_000 }
    const router = setup({ buyer: async () => new Response(JSON.stringify({ channels: [row] })), resolveChain: async () => chain, readChannelStates: undefined }, () => now)
    const list = async () => {
      // ethers answers the same question from memory for 250 ms.
      await new Promise((resolve) => setTimeout(resolve, 260))
      const { body, headers } = await listChannels(router, '/workspaces/ws_team/channels')
      return [body[0]?.settled, headers?.['x-antseed-channels-balance']]
    }
    const named = '2000000 1000000 1000'
    assert.deepEqual(await list(), ['0.000000', named])
    // The chain goes on, and the list is still the one read before.
    state.latest = { ...state.latest, number: 105, time: 1_010 }
    assert.deepEqual(await list(), ['0.000000', named])
    for (const replaced of [100, number]) state.hashes[replaced] = `0x${'bb'.repeat(31)}${replaced}`
    Object.assign(state.latest, replacement)
    assert.deepEqual(await list(), ['0.000000', 'unknown'])
    now += 30_001
    assert.deepEqual(await list(), ['0.900000', named])
    // Not known, so not claimed.
    state.blocksFail = true
    assert.deepEqual(await list(), ['0.900000', 'unknown'])
  }
})

test('GET channels does not take a block for another one after the same parent, with as much reserved in other channels', async (context) => {
  // A close that settles nothing more changes what is reserved, but not when the deposits last changed.
  const [first, second] = [`0x${'0a'.repeat(32)}`, `0x${'0b'.repeat(32)}`]
  const { state, chain } = await startChain(context, { number: 101, time: 1_002, settled: 0n, deposit: 1_000_000n, closed: second })
  let now = 1_700_000_000_000
  const rows = [[first, '900000'], [second, '100000']].map(([channelId, cumulativeSigned]) => ({ channelId, peerId: PEER_A, seller: OPERATOR, status: 'active', cumulativeSigned, deadline: 1_800_000_000 }))
  const router = setup({ buyer: async () => new Response(JSON.stringify({ channels: rows })), resolveChain: async () => chain, readChannelStates: undefined }, () => now)
  const list = async () => {
    // ethers answers the same question from memory for 250 ms.
    await new Promise((resolve) => setTimeout(resolve, 260))
    const { body, headers } = await listChannels(router, '/workspaces/ws_team/channels')
    return [body.map(({ spent }) => spent), headers?.['x-antseed-channels-balance']]
  }
  const named = '2000000 1000000 1000'
  assert.deepEqual(await list(), [['0.900000'], named])
  state.hashes[101] = `0x${'bb'.repeat(32)}`
  Object.assign(state.latest, { number: 105, closed: first })
  assert.deepEqual(await list(), [['0.900000'], 'unknown'])
  now += 30_001
  assert.deepEqual(await list(), [['0.100000'], named])
  // An RPC that cannot read a block by its hash: the channels as of its latest block, not claimed to go with a balance.
  state.byHashFails = true
  now += 30_001
  assert.deepEqual(await list(), [['0.100000'], 'unknown'])
})

test('applyChannelChainState lists a retired row only while the chain holds something for it', () => {
  const retired = mapChannel({ channelId: '0xc', peerId: PEER_A, status: 'ghost', cumulativeSigned: '1500000', cooperativeCloseSupported: true })!
  const state = (status: number, settled: bigint): ChannelChainState => ({ status, deposit: 1_000_000n, settled, closeRequestedAt: 0n })
  const open = applyChannelChainState(retired, state(1, 250_000n), 0)
  assert.deepEqual([open.status, open.reserved, open.settled, open.canCooperativeClose], ['active', '1.000000', '0.250000', false])
  assert.equal(applyChannelChainState(retired, state(1, 1_000_000n), 0).status, 'ghost')
  assert.equal(applyChannelChainState(retired, { ...state(0, 0n), deposit: 0n }, 1001, 1000).status, 'ghost')
  assert.equal(applyChannelChainState(retired, state(2, 250_000n), 0).status, 'settled')
})

test('applyChannelChainState maps close requests and ignores unknown channels', () => {
  const base = mapChannel({ channelId: '0xc', peerId: PEER_A, status: 'active', reserveCeiling: '1000000', cooperativeCloseSupported: true })!
  assert.equal(applyChannelChainState(base, undefined, 0), base)
  assert.equal(applyChannelChainState(base, { status: 0, deposit: 0n, settled: 0n, closeRequestedAt: 0n }, 0), base)
  assert.equal(applyChannelChainState(base, { status: 3, deposit: 1n, settled: 0n, closeRequestedAt: 0n }, 0).status, 'timedout')
  const closing = applyChannelChainState(base, { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 1000n }, 1000 + 899)
  assert.equal(closing.status, 'closing')
  assert.equal(closing.closeRequestedAt, 1_000_000)
  assert.equal(closing.canCooperativeClose, false)
  assert.equal(applyChannelChainState(base, { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 1000n }, 1000 + 900).status, 'withdrawable')
  // No on-chain record: kept while the reserve can still land, expired after its deadline. No contract holds it.
  const none = { status: 0, deposit: 0n, settled: 0n, closeRequestedAt: 0n }
  assert.equal(applyChannelChainState(base, { ...none, contract: OPERATOR }, 1000, 1000), base)
  // The block it was read at decides, where that is known: this clock can be ahead or behind.
  assert.equal(applyChannelChainState(base, { ...none, blockTime: 1000 }, 1002, 1000), base)
  assert.equal(applyChannelChainState(base, { ...none, blockTime: 1001 }, 998, 1000).status, 'expired')
  const expired = applyChannelChainState(base, none, 1001, 1000)
  assert.equal(expired.status, 'expired')
  assert.equal(expired.reserved, '0.000000')
  assert.equal(expired.canCooperativeClose, false)
})

test('GET channels hides a row the chain never recorded once its deadline passed', async () => {
  const sellerArgs: Array<ReadonlyMap<string, string>> = []
  const router = setup({
    readChannelStates: async (_chain, _ids, sellers) => {
      sellerArgs.push(sellers)
      return new Map([['0xchannel', { status: 0, deposit: 0n, settled: 0n, closeRequestedAt: 0n }]])
    },
  })
  assert.deepEqual((await listChannels(router, '/workspaces/ws_team/channels')).body, [])
  const [expired] = (await listChannels(router, '/workspaces/ws_team/channels?all=1')).body
  assert.equal(expired?.status, 'expired')
  // The seller address goes along, so a facade seller's channel is looked up behind the facade.
  assert.equal(sellerArgs[0]?.get('0xchannel'), OPERATOR)
})

test('POST channels/close names the chosen channel and waits past the seller timeout', async () => {
  const timeouts: Array<number | undefined> = []
  const router = setup({ buyer: (path, init) => { timeouts.push(init?.timeoutMs); return buyer.client(path, init) } })
  const channelId = `0x${'ab'.repeat(32)}`
  assert.deepEqual(await call(router, 'POST', '/workspaces/ws_team/channels/close', orgAdmin, { peerId: PEER_A, channelId }), { ok: true })
  assert.deepEqual(lastRequest(buyer, (url) => url === '/_antseed/channels/close')?.body, { peerId: PEER_A, channelId, includeAuth: true, identity: 'team-a' })
  assert.ok((timeouts.at(-1) ?? 0) > 60_000)
})

test('POST channels/close needs an org admin', async () => {
  const router = setup()
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/channels/close', member, { peerId: PEER_A }), 403)
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/channels/close', wsAdmin, { peerId: PEER_A }), 403)
  audits.length = 0
  assert.deepEqual(await call(router, 'POST', '/workspaces/ws_team/channels/close', orgAdmin, { peerId: `0x${PEER_A.toUpperCase()}` }), { ok: true })
  assert.deepEqual(audits.map((entry) => entry.action), ['channel.close'])
  const sent = lastRequest(buyer, (url) => url === '/_antseed/channels/close')
  assert.deepEqual(sent?.body, { peerId: PEER_A, includeAuth: true, identity: 'team-a' })
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/channels/close', orgAdmin, { peerId: 'nope' }), 400, 'invalid_peer')
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/channels/close', orgAdmin, { peerId: PEER_A, channelId: '0xnope' }), 400, 'invalid_channel')
  closeResult = { version: 1, channelId: '0xchannel', status: 'rejected', code: 'busy', reason: 'seller busy' }
  try {
    await rejectsWith(call(router, 'POST', '/workspaces/ws_team/channels/close', orgAdmin, { peerId: PEER_A }), 409, 'close_rejected')
  } finally {
    closeResult = { version: 1, channelId: '0xchannel', status: 'closed' }
  }
})

// ── Rewards & chain ──────────────────────────────────────────────────────

const CHAIN: AntsChainConfig = {
  chainId: 'base-mainnet',
  evmChainId: 8453,
  rpcUrl: 'https://base.example-rpc.test/v2/SECRET-API-KEY',
  depositsContractAddress: `0x${'d1'.repeat(20)}`,
  channelsContractAddress: `0x${'c1'.repeat(20)}`,
  usdcContractAddress: `0x${'a1'.repeat(20)}`,
  usageRewardsAddress: `0x${'e1'.repeat(20)}`,
  explorerApiUrl: 'https://explorer.example.test',
}

function rewardsView(buyerTotal: string): RewardsView {
  return {
    currentEpoch: 9,
    firstRewardedEpoch: 3,
    staker: { total: '0', positions: [] },
    sellerUsage: { total: '0', agentId: 0, epochs: [], claimable: false },
    buyerUsage: {
      total: buyerTotal,
      epochs: [{ epoch: 7, amount: buyerTotal, claimed: false }, { epoch: 6, amount: '0', claimed: true }],
      operator: OPERATOR,
      claimable: false,
      recipient: OPERATOR,
    },
    legacy: { seller: '0', buyer: '500000000000000000', contract: null, buyerClaimable: false },
    locked: { locked: '0', claimable: '0', policy: null, pool: null },
    total: buyerTotal,
  }
}

test('GET rewards offers the legacy buyer emissions as their own claim', async () => {
  const LEGACY = `0x${'1e'.repeat(20)}`
  const router = setup({
    resolveChain: async () => CHAIN,
    readRewards: async () => {
      const view = rewardsView('0')
      return { ...view, legacy: { ...view.legacy, contract: LEGACY }, legacyEpochs: [0, 1, 2] }
    },
  })
  const rewards = await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards
  assert.equal(rewards.pendingAnts, '0.5')
  assert.deepEqual(rewards.legacy, { pendingAnts: '0.5', contract: LEGACY, epochs: [0, 1, 2] })
})

test('GET rewards maps buyer rewards and caches them for 5 min, then refreshes in the background', async () => {
  let now = 1_700_000_000_000
  const reads: string[] = []
  const router = setup({
    resolveChain: async () => CHAIN,
    readRewards: async (_chain, address) => { reads.push(address); return rewardsView('2000000000000000000') },
  }, () => now)
  const first = await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards
  assert.deepEqual(first, {
    address: TEAM_WALLET.address,
    pendingAnts: '2.5',
    claimedAnts: '0',
    epochs: [{ epoch: 7, pendingAnts: '2', claimed: false }, { epoch: 6, pendingAnts: '0', claimed: true }],
    // Legacy ANTS without a contract (or epochs) to claim from are counted but not offered.
    legacy: null,
    operator: OPERATOR,
  })
  now += 299_000
  await call(router, 'GET', '/workspaces/ws_team/rewards', member)
  assert.equal(reads.length, 1)
  now += 2_000
  // Expired: answered from the cache at once while it re-reads.
  assert.deepEqual(await call(router, 'GET', '/workspaces/ws_team/rewards', member), first)
  assert.equal(reads.length, 2)
  await new Promise((resolve) => setImmediate(resolve))
  await call(router, 'GET', '/workspaces/ws_default/rewards', member)
  assert.deepEqual(reads, [TEAM_WALLET.address, TEAM_WALLET.address, DEFAULT_WALLET.address])
  await rejectsWith(call(router, 'GET', '/workspaces/ws_team/rewards', outsider), 403)
})

test('GET rewards with fresh=1 re-reads the chain instead of serving the cache', async () => {
  let pending = '2000000000000000000'
  const router = setup({ readRewards: async () => rewardsView(pending) })
  const first = await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards
  assert.equal(first.pendingAnts, '2.5')
  pending = '0'
  assert.equal((await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards).pendingAnts, '2.5')
  const fresh = await call(router, 'GET', '/workspaces/ws_team/rewards?fresh=1', member) as Rewards
  assert.equal(fresh.pendingAnts, '0.5')
  assert.equal(fresh.stale, undefined)
})

test('GET rewards with fresh=1 keeps the last value when the chain cannot be read, and backs off', async () => {
  let calls = 0
  let fail = false
  const router = setup({ readRewards: async () => { calls += 1; if (fail) throw new Error('rpc down'); return rewardsView('2000000000000000000') } })
  assert.equal((await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards).pendingAnts, '2.5')
  fail = true
  const forced = await call(router, 'GET', '/workspaces/ws_team/rewards?fresh=1', member) as Rewards
  assert.equal(forced.pendingAnts, '2.5')
  assert.equal(forced.stale, true)
  // Plain reads keep the cached value, and neither they nor another fresh read retry the chain during the backoff.
  assert.equal((await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards).pendingAnts, '2.5')
  assert.equal((await call(router, 'GET', '/workspaces/ws_team/rewards?fresh=1', member) as Rewards).pendingAnts, '2.5')
  assert.equal(calls, 2)
})

test('GET rewards lets one fresh=1 read per wallet through every 5 s', async () => {
  let now = 1_700_000_000_000
  let calls = 0
  const router = setup({ readRewards: async () => { calls += 1; return rewardsView('0') } }, () => now)
  await call(router, 'GET', '/workspaces/ws_team/rewards', member)
  await call(router, 'GET', '/workspaces/ws_team/rewards?fresh=1', member)
  await call(router, 'GET', '/workspaces/ws_team/rewards?fresh=1', member)
  assert.equal(calls, 2)
  now += 5_000
  await call(router, 'GET', '/workspaces/ws_team/rewards?fresh=1', member)
  assert.equal(calls, 3)
})

test('GET rewards with fresh=1 reads the chain again after a read already in flight', async () => {
  let pending = '2000000000000000000'
  let calls = 0
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  const router = setup({
    readRewards: async () => {
      calls += 1
      const value = rewardsView(pending)
      if (calls === 1) await held
      return value
    },
  })
  const before = call(router, 'GET', '/workspaces/ws_team/rewards', member) as Promise<Rewards>
  await new Promise((resolve) => setImmediate(resolve))
  pending = '0'
  const fresh = call(router, 'GET', '/workspaces/ws_team/rewards?fresh=1', member) as Promise<Rewards>
  release()
  assert.equal((await before).pendingAnts, '2.5')
  assert.equal((await fresh).pendingAnts, '0.5')
  assert.equal(calls, 2)
})

test('GET rewards backs off after a failed read instead of retrying the chain on every request', async () => {
  let now = 1_700_000_000_000
  let calls = 0
  const router = setup({
    resolveChain: async () => CHAIN,
    readRewards: async () => { calls += 1; if (calls === 1) throw new Error('rpc down'); return rewardsView('0') },
  }, () => now)
  await rejectsWith(call(router, 'GET', '/workspaces/ws_team/rewards', member), 502, 'rewards_unavailable')
  await rejectsWith(call(router, 'GET', '/workspaces/ws_team/rewards', member), 502, 'rewards_unavailable')
  assert.equal(calls, 1)
  now += 30_000
  const rewards = await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards
  assert.equal(rewards.pendingAnts, '0.5')
  assert.equal(calls, 2)
})

test('GET rewards serves the last value marked stale when the chain cannot be read', async () => {
  let now = 1_700_000_000_000
  let fail = false
  const router = setup({
    resolveChain: async () => CHAIN,
    readRewards: async () => { if (fail) throw new Error('429'); return rewardsView('1000000000000000000') },
  }, () => now)
  const first = await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards
  assert.equal(first.stale, undefined)
  fail = true
  now += 11 * 60_000
  const stale = await call(router, 'GET', '/workspaces/ws_team/rewards', member) as Rewards
  assert.equal(stale.stale, true)
  assert.equal(stale.pendingAnts, first.pendingAnts)
})

test('GET chain lists contracts and never leaks the configured RPC URL', async () => {
  const router = setup({ resolveChain: async () => CHAIN })
  const chain = await call(router, 'GET', '/chain', member) as ChainInfo
  assert.equal(chain.chainId, 8453)
  assert.equal(chain.name, 'base-mainnet')
  assert.equal(chain.explorerUrl, 'https://basescan.org')
  assert.ok(chain.rpcUrl && !chain.rpcUrl.includes('SECRET'), String(chain.rpcUrl))
  assert.equal(chain.contracts['deposits'], CHAIN.depositsContractAddress)
  assert.equal(chain.contracts['channels'], CHAIN.channelsContractAddress)
  assert.equal(chain.contracts['usdc'], CHAIN.usdcContractAddress)
  assert.equal(chain.contracts['usageRewards'], CHAIN.usageRewardsAddress)
  assert.equal(chain.contracts['explorerApiUrl'], undefined)
})

test('GET chain never passes on a configured RPC URL for an unknown chain', () => {
  const custom = { chainId: 'custom-chain', evmChainId: 999_999, rpcUrl: 'https://rpc.example.test/v2/SECRET', fallbackRpcUrls: ['https://public-rpc.example.test'] }
  assert.equal(chainInfo(custom as AntsChainConfig).rpcUrl, null)
  assert.equal(chainInfo({ ...custom, rpcUrl: 'http://10.0.0.5:8545', fallbackRpcUrls: [] } as AntsChainConfig).rpcUrl, null)
})

// ── Operator authorization ───────────────────────────────────────────────

const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60_000
/** Owner signed in a minute ago with a passkey; OPERATOR is one of their wallets, added two days ago. */
const freshOwner: WalletRouteOverrides = {
  resolveChain: async () => CHAIN,
  readOperator: async () => null,
  sessionSignIn: (sessionId) => (sessionId === 'session-m_owner' ? { authenticatedAt: NOW - 60_000, credentialId: 'cred_passkey' } : null),
  memberWallets: (memberId) => (memberId === 'm_owner'
    ? { wallets: [{ id: 'cred_operator', address: OPERATOR.toLowerCase(), createdAt: NOW - 2 * DAY }], total: 2 }
    : { wallets: [], total: 0 }),
}

test('POST wallet/operator-auth signs SetOperator with the workspace wallet', async () => {
  const nonces: string[] = []
  const router = setup({ ...freshOwner, operatorNonce: async (_chain, buyerAddress) => { nonces.push(buyerAddress); return 3n } })
  audits.length = 0
  const auth = await call(router, 'POST', '/workspaces/ws_team/wallet/operator-auth', owner, { operator: OPERATOR.toUpperCase().replace('0X', '0x') }) as { buyer: string; nonce: string; signature: string }
  assert.equal(auth.buyer, TEAM_WALLET.address)
  assert.equal(auth.nonce, '3')
  assert.deepEqual(nonces, [TEAM_WALLET.address])
  const signer = verifyTypedData(makeDepositsDomain(CHAIN.evmChainId, CHAIN.depositsContractAddress!), SET_OPERATOR_TYPES, { operator: OPERATOR, nonce: 3n }, auth.signature)
  assert.equal(signer, TEAM_WALLET.address)
  assert.deepEqual(audits.map((entry) => entry.action), ['wallet.operator_auth'])
  assert.equal(audits[0]!.details?.['nonce'], '3')
})

test('POST wallet/operator-auth is for a freshly signed-in owner only', async () => {
  const router = setup({ ...freshOwner, operatorNonce: async () => 0n })
  const path = '/workspaces/ws_team/wallet/operator-auth'
  // Workspace admins (who used to be allowed), org admins, members, tokens and key sessions are refused.
  await rejectsWith(call(router, 'POST', path, wsAdmin, { operator: OPERATOR }), 403, 'forbidden')
  await rejectsWith(call(router, 'POST', path, orgAdmin, { operator: OPERATOR }), 403, 'forbidden')
  await rejectsWith(call(router, 'POST', path, member, { operator: OPERATOR }), 403, 'forbidden')
  await rejectsWith(call(router, 'POST', path, { kind: 'token', tokenId: 'tok_1', scope: 'admin' }, { operator: OPERATOR }), 403, 'forbidden')
  await rejectsWith(call(router, 'POST', path, { kind: 'key', keyId: 'key_1', sessionId: 's' }, { operator: OPERATOR }), 403, 'forbidden')
  // The operator must be one of the owner's own wallets.
  audits.length = 0
  await rejectsWith(call(router, 'POST', path, owner, { operator: `0x${'0c'.repeat(20)}` }), 403, 'operator_not_yours')
  assert.deepEqual(audits.map((entry) => entry.action), ['wallet.operator_auth.denied'])
  // A sign-in older than five minutes needs a re-auth.
  const stale = setup({ ...freshOwner, operatorNonce: async () => 0n, sessionSignIn: () => ({ authenticatedAt: NOW - 6 * 60_000, credentialId: 'cred_passkey' }) })
  await rejectsWith(call(stale, 'POST', path, owner, { operator: OPERATOR }), 403, 'reauth_required')
  const unknownSession = setup({ ...freshOwner, operatorNonce: async () => 0n, sessionSignIn: () => null })
  await rejectsWith(call(unknownSession, 'POST', path, owner, { operator: OPERATOR }), 403, 'reauth_required')
  // A session from before sign-ins recorded their credential.
  const unknownCredential = setup({ ...freshOwner, operatorNonce: async () => 0n, sessionSignIn: () => ({ authenticatedAt: NOW - 60_000, credentialId: null }) })
  await rejectsWith(call(unknownCredential, 'POST', path, owner, { operator: OPERATOR }), 403, 'reauth_required')
  // Cloudflare Access principals can't confirm: they need a passkey/wallet session.
  await rejectsWith(call(router, 'POST', path, { ...(owner as Extract<Principal, { kind: 'member' }>), sessionId: 'cf-access:0123456789abcdef' }, { operator: OPERATOR }), 403, 'reauth_unavailable')
})

test('POST wallet/operator-auth refuses a wallet added less than 24 hours ago', async () => {
  const path = '/workspaces/ws_team/wallet/operator-auth'
  const wallets = (createdAt: number): WalletRouteOverrides['memberWallets'] => () => ({ wallets: [{ id: 'cred_operator', address: OPERATOR.toLowerCase(), createdAt }], total: 2 })
  audits.length = 0
  const tooNew = setup({ ...freshOwner, operatorNonce: async () => 0n, memberWallets: wallets(NOW - 2 * 60_000) })
  const refused = await call(tooNew, 'POST', path, owner, { operator: OPERATOR }).then(() => null, (error: unknown) => error as { status: number; code: string; message: string })
  assert.equal(refused?.status, 403)
  assert.equal(refused?.code, 'operator_too_new')
  assert.match(refused!.message, /24 hours/)
  assert.match(refused!.message, /about 24 hours/)
  assert.deepEqual(audits.map((entry) => entry.action), ['wallet.operator_auth.denied'])
  const almost = setup({ ...freshOwner, operatorNonce: async () => 0n, memberWallets: wallets(NOW - DAY + 30 * 60_000) })
  await rejectsWith(call(almost, 'POST', path, owner, { operator: OPERATOR }), 403, 'operator_too_new')
  const oldEnough = setup({ ...freshOwner, operatorNonce: async () => 0n, memberWallets: wallets(NOW - DAY) })
  assert.ok(await call(oldEnough, 'POST', path, owner, { operator: OPERATOR }))
})

test('POST wallet/operator-auth wants the re-auth done with another credential than the operator wallet', async () => {
  const path = '/workspaces/ws_team/wallet/operator-auth'
  const viaOperator: WalletRouteOverrides['sessionSignIn'] = () => ({ authenticatedAt: NOW - 60_000, credentialId: 'cred_operator' })
  const withOthers = setup({ ...freshOwner, operatorNonce: async () => 0n, sessionSignIn: viaOperator })
  await rejectsWith(call(withOthers, 'POST', path, owner, { operator: OPERATOR }), 403, 'reauth_other_credential')
  // The operator wallet is the owner's only sign-in method: the 24 h age is the safeguard.
  const onlyWallet = setup({
    ...freshOwner,
    operatorNonce: async () => 0n,
    sessionSignIn: viaOperator,
    memberWallets: () => ({ wallets: [{ id: 'cred_operator', address: OPERATOR.toLowerCase(), createdAt: NOW - 2 * DAY }], total: 1 }),
  })
  assert.ok(await call(onlyWallet, 'POST', path, owner, { operator: OPERATOR }))
})

test('POST wallet/operator-auth needs an address and a wallet key', async () => {
  const router = setup({ ...freshOwner, operatorNonce: async () => 0n })
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/wallet/operator-auth', owner, { operator: 'nope' }), 400, 'invalid_operator')
  await rejectsWith(call(router, 'POST', '/workspaces/ws_team/wallet/operator-auth', owner, { operator: `0x${'0'.repeat(40)}` }), 400, 'invalid_operator')
  const keyless = setup({ ...freshOwner, operatorNonce: async () => 0n, loadWallet: async () => null })
  await rejectsWith(call(keyless, 'POST', '/workspaces/ws_team/wallet/operator-auth', owner, { operator: OPERATOR }), 409, 'wallet_unavailable')
  const offline = setup({ ...freshOwner, operatorNonce: async () => { throw new Error('rpc down') } })
  await rejectsWith(call(offline, 'POST', '/workspaces/ws_team/wallet/operator-auth', owner, { operator: OPERATOR }), 502, 'chain_unavailable')
})

test('an operator change seen by sync drops cached rewards and asks the buyer to re-read its balances', async () => {
  let now = 1_700_000_000_000
  let operator: string | null = null
  let rewardReads = 0
  const router = setup({
    resolveChain: async () => CHAIN,
    readRewards: async () => { rewardReads += 1; return rewardsView('0') },
    readOperator: async () => operator,
  }, () => now)
  await call(router, 'GET', '/workspaces/ws_team/rewards', member)
  await call(router, 'GET', '/workspaces/ws_team/wallet/operator', member)
  await call(router, 'GET', '/workspaces/ws_team/rewards', member)
  assert.equal(rewardReads, 1)
  operator = OPERATOR
  now += 5_000
  await call(router, 'POST', '/workspaces/ws_team/wallet/operator/sync', member, {})
  // The balance refresh is fire-and-forget: wait for it to reach the buyer instead of a fixed
  // 20 ms, which a loaded CI runner overshot.
  const refreshed = () => buyer.requests.some((req) => req.url === '/_antseed/balances?fresh=1&identity=team-a')
  for (const deadline = Date.now() + 5_000; !refreshed() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(refreshed())
  await call(router, 'GET', '/workspaces/ws_team/rewards', member)
  assert.equal(rewardReads, 2, 'rewards re-read with the new operator')
})

// ── The running buyer's wallet is the source of truth ───────────────────

/** What the running buyer pays from for `default`: another wallet than the cached one and than the key here. */
const LIVE_DEFAULT = new Wallet(`0x${'66'.repeat(32)}`)
const liveBuyer: WalletRouteOverrides = {
  walletAddress: undefined,
  buyerAddresses: async () => new Map([['default', LIVE_DEFAULT.address], ['team-a', TEAM_WALLET.address]]),
}

test('operator reads and rewards use the live buyer address, never the cached one', async () => {
  const operatorReads: string[] = []
  const rewardReads: string[] = []
  const router = setup({
    ...freshOwner,
    ...liveBuyer,
    readOperator: async (_chain, buyerAddress) => { operatorReads.push(buyerAddress); return null },
    readRewards: async (_chain, address) => { rewardReads.push(address); return rewardsView('0') },
  })
  cacheWrites.length = 0
  const state = await call(router, 'GET', '/workspaces/ws_default/wallet/operator', member) as { buyer: string }
  assert.equal(state.buyer, LIVE_DEFAULT.address)
  assert.deepEqual(operatorReads, [LIVE_DEFAULT.address])
  await call(router, 'GET', '/workspaces/ws_default/rewards', member)
  assert.deepEqual(rewardReads, [LIVE_DEFAULT.address])
  // The stale display cache (DEFAULT_WALLET) is corrected from the buyer.
  assert.deepEqual(cacheWrites, [{ buyerIdentity: 'default', address: LIVE_DEFAULT.address }])
})

test('signing is refused with wallet_mismatch when the key here is not the buyer\'s wallet', async () => {
  const router = setup({ ...freshOwner, ...liveBuyer, operatorNonce: async () => 0n })
  audits.length = 0
  let error: unknown
  try {
    await call(router, 'POST', '/workspaces/ws_default/wallet/operator-auth', owner, { operator: OPERATOR })
  } catch (err) {
    error = err
  }
  assert.ok(error instanceof ConsoleError)
  assert.equal(error.status, 409)
  assert.equal(error.code, 'wallet_mismatch')
  assert.deepEqual(error.details, { signingAddress: DEFAULT_WALLET.address, buyerAddress: LIVE_DEFAULT.address })
  assert.match(error.message, new RegExp(`${DEFAULT_WALLET.address}.*${LIVE_DEFAULT.address}`))
  assert.deepEqual(audits.map((entry) => entry.action), ['wallet.operator_auth.denied'])
  await rejectsWith(call(router, 'POST', '/workspaces/ws_default/wallet/card-link', member, { amountUsd: 10, provider: 'crossmint' }), 409, 'wallet_mismatch')
  // A key that matches the buyer still signs.
  const ok = await call(router, 'POST', '/workspaces/ws_team/wallet/operator-auth', owner, { operator: OPERATOR }) as { buyer: string }
  assert.equal(ok.buyer, TEAM_WALLET.address)
})
