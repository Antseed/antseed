import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { Contract, Interface, isError } from 'ethers'
import { GasAutoRefueler, type GasRefuelEvent } from '@antseed/node'
import { startFakeChainRpc } from './chain-rpc-test-support.js'
import { ChainRpcProvider, MULTICALL3_ADDRESS, redact, redactUrlsIn, resetSharedChainProviders, RpcUnavailableError, sharedChainProvider, type RpcTransport } from './chain-rpc.js'

const USDC = '0x' + 'a1'.repeat(20)
const ERC20 = ['function balanceOf(address owner) view returns (uint256)']
const addresses = Array.from({ length: 5 }, (_, index) => '0x' + String(index + 1).padStart(2, '0').repeat(20))

test('identical reads in flight share one request', async (t) => {
  const rpc = await startFakeChainRpc()
  t.after(() => rpc.close())
  const provider = new ChainRpcProvider([rpc.url], 8453)
  t.after(() => provider.destroy())
  // `send` skips ethers' own short-lived result cache, so this exercises the provider's coalescing.
  const read = () => provider.send('eth_getCode', [addresses[0], 'latest']) as Promise<string>
  assert.deepEqual(await Promise.all([read(), read(), read()]), ['0x6080604052', '0x6080604052', '0x6080604052'])
  assert.equal(rpc.requests, 1)
  assert.equal(provider.stats().coalesced, 2)
  await read()
  assert.equal(rpc.requests, 1, 'deployed code is remembered')
})

test('concurrent eth_calls go out as one Multicall3 call', async (t) => {
  const rpc = await startFakeChainRpc()
  t.after(() => rpc.close())
  addresses.forEach((address, index) => rpc.usdc.set(address.toLowerCase(), BigInt(index + 1) * 1_000_000n))
  const provider = new ChainRpcProvider([rpc.url], 8453)
  t.after(() => provider.destroy())
  const usdc = new Contract(USDC, ERC20, provider)
  const read = () => Promise.all(addresses.map((address) => usdc.getFunction('balanceOf').staticCall(address) as Promise<bigint>))
  assert.deepEqual(await read(), [1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n, 5_000_000n])
  // One probe for Multicall3's code, then one aggregate3 call.
  assert.deepEqual(rpc.byMethod, { eth_getCode: 1, eth_call: 1 })
  assert.equal(rpc.batchedCalls, 5)
  rpc.reset()
  await read()
  assert.deepEqual(rpc.byMethod, { eth_call: 1 }, 'the Multicall3 code is remembered')
})

test('without Multicall3 the calls are sent one by one', async (t) => {
  const rpc = await startFakeChainRpc({ multicall: false })
  t.after(() => rpc.close())
  const provider = new ChainRpcProvider([rpc.url], 8453)
  t.after(() => provider.destroy())
  const usdc = new Contract(USDC, ERC20, provider)
  await Promise.all(addresses.map((address) => usdc.getFunction('balanceOf').staticCall(address)))
  assert.equal(rpc.byMethod['eth_call'], 5)
})

test('only allow-listed reads are batched: anything else keeps its own eth_call and msg.sender', async (t) => {
  const rpc = await startFakeChainRpc()
  t.after(() => rpc.close())
  const provider = new ChainRpcProvider([rpc.url], 8453)
  t.after(() => provider.destroy())
  const token = new Contract(USDC, [...ERC20, 'function allowance(address owner, address spender) view returns (uint256)'], provider)
  await Promise.all([
    ...addresses.slice(0, 2).map((address) => token.getFunction('balanceOf').staticCall(address)),
    token.getFunction('allowance').staticCall(addresses[0], addresses[1]),
    token.getFunction('allowance').staticCall(addresses[1], addresses[2]),
  ])
  // One aggregate3 for the two balanceOf reads, one eth_call per allowance.
  assert.deepEqual(rpc.byMethod, { eth_getCode: 1, eth_call: 3 })
  assert.equal(rpc.batchedCalls, 2)
})

test('buyer reward reads are batched', async (t) => {
  const rpc = await startFakeChainRpc()
  t.after(() => rpc.close())
  const provider = new ChainRpcProvider([rpc.url], 8453)
  t.after(() => provider.destroy())
  const rewards = new Contract(USDC, ['function pendingBuyerReward(address buyer, uint256 epoch) view returns (uint256)', 'function currentEpoch() view returns (uint256)'], provider)
  await Promise.all([
    rewards.getFunction('pendingBuyerReward').staticCall(addresses[0], 3),
    rewards.getFunction('pendingBuyerReward').staticCall(addresses[0], 4),
    rewards.getFunction('currentEpoch').staticCall(),
  ])
  assert.deepEqual(rpc.byMethod, { eth_getCode: 1, eth_call: 1 })
  assert.equal(rpc.batchedCalls, 3)
})

test('a reverting call inside a batch fails alone, as a CALL_EXCEPTION', async (t) => {
  const multicall = new Interface(['function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)'])
  const word = (value: bigint) => '0x' + value.toString(16).padStart(64, '0')
  const transport: RpcTransport = async (_url, body) => {
    const request = JSON.parse(body) as { id: number; method: string; params: [{ to: string; data: string }] }
    if (request.method === 'eth_getCode') return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: '0x60' } }
    assert.equal(request.params[0].to.toLowerCase(), MULTICALL3_ADDRESS.toLowerCase())
    const [calls] = multicall.decodeFunctionData('aggregate3', request.params[0].data) as unknown as [unknown[]]
    const results = calls.map((_, index) => index === 1 ? { success: false, returnData: '0x' } : { success: true, returnData: word(7n) })
    return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: multicall.encodeFunctionResult('aggregate3', [results]) } }
  }
  const provider = new ChainRpcProvider(['https://rpc.example.test'], 8453, { transport })
  t.after(() => provider.destroy())
  const usdc = new Contract(USDC, ERC20, provider)
  const settled = await Promise.allSettled(addresses.slice(0, 3).map((address) => usdc.getFunction('balanceOf').staticCall(address)))
  assert.equal(settled[0]!.status, 'fulfilled')
  assert.equal((settled[0] as PromiseFulfilledResult<bigint>).value, 7n)
  assert.equal(settled[1]!.status, 'rejected')
  assert.ok(isError((settled[1] as PromiseRejectedResult).reason, 'CALL_EXCEPTION'))
  assert.equal(settled[2]!.status, 'fulfilled')
})

test('a read of an older block is refused only when no endpoint was merely unavailable, and backs none off', async (t) => {
  let now = 1_000_000
  let fallback = 429
  const transport: RpcTransport = async (url, body) => {
    const { id, params } = JSON.parse(body) as { id: number; params: [unknown, string] }
    const status = params[1] === 'latest' && fallback !== 429 ? 200 : url.includes('primary') ? 403 : fallback
    return { status, body: status === 200 ? { jsonrpc: '2.0', id, result: '0x01' } : null }
  }
  const provider = new ChainRpcProvider(['https://primary.example.test', 'https://fallback.example.test'], undefined, { transport, now: () => now, random: () => 0, backoffBaseMs: 1_000 })
  t.after(() => provider.destroy())
  const read = (block: string) => provider.send('eth_call', [{ to: USDC, data: '0x' }, block]).then(() => 'answered', (error: Error) => error.name)
  // Rate limited, then backing off, then down: worth asking again. Refused by both: not.
  assert.equal(await read('finalized'), 'RpcUnavailableError')
  assert.equal(await read('finalized'), 'RpcUnavailableError')
  now += 10_000
  fallback = 503
  assert.equal(await read('finalized'), 'RpcUnavailableError')
  fallback = 403
  assert.equal(await read('finalized'), 'Error')
  assert.equal(await read('latest'), 'answered')
})

test('a block an endpoint no longer has is read from the next one, and the endpoint still serves the latest', async (t) => {
  let error: Record<string, unknown> = {}
  let fallback: 'answers' | 'refuses' | 'busy' = 'answers'
  const asked: string[] = []
  const transport: RpcTransport = async (url, body) => {
    const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: [unknown, string] }
    if (method === 'eth_chainId') return { status: 200, body: { jsonrpc: '2.0', id, result: '0x2105' } }
    const primary = url.includes('primary')
    asked.push(primary ? 'primary' : 'fallback')
    if (!primary && fallback === 'busy') return { status: 429, body: null }
    const refused = params[1] !== 'latest' && (primary || fallback === 'refuses')
    return { status: 200, body: { jsonrpc: '2.0', id, ...(refused ? { error } : { result: primary ? '0x01' : '0x02' }) } }
  }
  const provider = new ChainRpcProvider(['https://primary.example.test', 'https://fallback.example.test'], undefined, { transport, requestsPerSecond: 1_000 })
  t.after(() => provider.destroy())
  const read = async (block: string) => {
    asked.length = 0
    const answer = await provider.send('eth_call', [{ to: USDC, data: '0x' }, block]).catch((reason: Error & { info?: { error?: { code?: number } } }) => reason.info?.error?.code ?? reason.name) as unknown
    return [answer, ...asked]
  }
  for (const message of ['missing trie node 1f3a (path ) state 0x1f3a is not available', 'historical state 1f3a is not available', 'state has been pruned at this block', 'header not found', 'finalized block not found']) {
    error = { code: -32000, message }
    assert.deepEqual(await read('finalized'), ['0x02', 'primary', 'fallback'], message)
    assert.deepEqual(await read('latest'), ['0x01', 'primary'], message)
  }
  // Refused by both: what the endpoint said. Not when the other was merely busy.
  fallback = 'refuses'
  assert.deepEqual(await read('finalized'), [-32000, 'primary', 'fallback'])
  // A contract's own revert is the answer, whatever its reason says.
  for (const revert of [{ code: 3, message: 'execution reverted: state pruned', data: '0x08c379a0' }, { code: -32000, message: 'execution reverted: header not found' }]) {
    error = revert
    assert.deepEqual(await read('finalized'), [revert.code, 'primary'])
  }
  error = { code: -32000, message: 'missing trie node' }
  fallback = 'busy'
  assert.deepEqual(await read('finalized'), ['RpcUnavailableError', 'primary', 'fallback'])
})

test('an aggregate refused with HTTP 413 falls back to one call each', async (t) => {
  const word = (value: bigint) => '0x' + value.toString(16).padStart(64, '0')
  let aggregates = 0
  let singles = 0
  const transport: RpcTransport = async (_url, body) => {
    const request = JSON.parse(body) as { id: number; method: string; params: [{ to: string; data: string }] }
    if (request.method === 'eth_getCode') return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: '0x60' } }
    if (request.params[0].to.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase()) {
      aggregates += 1
      return { status: 413, body: null }
    }
    singles += 1
    return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: word(5n) } }
  }
  const provider = new ChainRpcProvider(['https://rpc.example.test'], 8453, { transport })
  t.after(() => provider.destroy())
  const usdc = new Contract(USDC, ERC20, provider)
  const values = await Promise.all(addresses.slice(0, 3).map((address) => usdc.getFunction('balanceOf').staticCall(address)))
  assert.deepEqual(values, [5n, 5n, 5n])
  assert.equal(aggregates, 1)
  assert.equal(singles, 3)
})

test('a rate-limited endpoint is skipped for a jittered, growing back-off; then the call fails fast without touching the network', async (t) => {
  const primary = await startFakeChainRpc()
  const fallback = await startFakeChainRpc()
  t.after(() => primary.close())
  t.after(() => fallback.close())
  let now = 1_000_000
  const provider = new ChainRpcProvider([primary.url, fallback.url], 8453, { now: () => now, random: () => 0, backoffBaseMs: 2_000, batchWindowMs: null })
  t.after(() => provider.destroy())

  primary.rateLimit(Number.POSITIVE_INFINITY)
  assert.equal(await provider.getBalance(addresses[0]!), 0n, 'the fallback answers')
  assert.equal(primary.requests, 1)
  assert.equal(fallback.requests, 2, 'its eth_chainId, then the read')
  await provider.getBalance(addresses[1]!)
  assert.equal(primary.requests, 1, 'the throttling endpoint is not retried while it backs off')
  assert.equal(fallback.requests, 3)

  fallback.rateLimitStyle = 'jsonrpc'
  fallback.rateLimit(Number.POSITIVE_INFINITY)
  now += 5_000 // past the primary's first back-off (2 s base, equal jitter at random()=0 → 1 s)
  await assert.rejects(provider.getBalance(addresses[2]!), (error: unknown) => error instanceof RpcUnavailableError || /rate limiting/.test(String(error)))
  const sent = primary.requests + fallback.requests
  await assert.rejects(provider.getBalance(addresses[3]!), /backing off/)
  assert.equal(primary.requests + fallback.requests, sent, 'refused locally while every endpoint backs off')
  assert.equal(provider.stats().shortCircuited, 1)

  // Second consecutive failure of the primary: 4 s base → at least 2 s.
  const until = provider.unavailableUntil
  assert.ok(until >= now + 1_000)
  primary.rateLimit(0)
  fallback.rateLimit(0)
  now = until + 1
  assert.equal(await provider.getBalance(addresses[4]!), 0n, 'recovers once the back-off passes')
})

test('Retry-After is honoured as the minimum back-off', async (t) => {
  let now = 0
  let calls = 0
  const transport: RpcTransport = async (_url, body) => {
    calls++
    if (calls === 1) return { status: 429, body: null, retryAfterMs: 30_000 }
    return { status: 200, body: { jsonrpc: '2.0', id: JSON.parse(body).id, result: '0x0' } }
  }
  const provider = new ChainRpcProvider(['https://rpc.example.test'], 8453, { transport, now: () => now, random: () => 0, batchWindowMs: null })
  t.after(() => provider.destroy())
  const read = () => provider.send('eth_blockNumber', [])
  await assert.rejects(read())
  now = 29_000
  await assert.rejects(read(), /backing off/)
  assert.equal(calls, 1)
  now = 30_001
  assert.equal(await read(), '0x0')
})

test('one shared provider per chain and endpoint list', () => {
  resetSharedChainProviders()
  const a = sharedChainProvider({ evmChainId: 8453, rpcUrl: 'https://one.example.test', fallbackRpcUrls: ['https://two.example.test'] })
  const b = sharedChainProvider({ evmChainId: 8453, rpcUrl: 'https://one.example.test', fallbackRpcUrls: ['https://two.example.test'] })
  const c = sharedChainProvider({ evmChainId: 8453, rpcUrl: 'https://three.example.test' })
  assert.equal(a, b)
  assert.notEqual(a, c)
  resetSharedChainProviders()
})

test('redact keeps only the http(s) origin of an RPC URL', () => {
  assert.equal(redact('https://mainnet.base.org'), 'https://mainnet.base.org')
  assert.equal(redact('https://mainnet.base.org/'), 'https://mainnet.base.org')
  assert.equal(redact('http://127.0.0.1:8545'), 'http://127.0.0.1:8545')
  assert.equal(redact('https://lb.drpc.live/Z'), 'https://lb.drpc.live/…')
  assert.equal(redact('https://base-mainnet.g.alchemy.com/v2/alchemy-key'), 'https://base-mainnet.g.alchemy.com/…')
  assert.equal(redact('https://rpc.example.test/v1/base/path-key'), 'https://rpc.example.test/…')
  assert.equal(redact('https://rpc.example.test/?apikey=query-key'), 'https://rpc.example.test/…')
  assert.equal(redact('https://rpc.example.test/#fragment-key'), 'https://rpc.example.test/…')
  assert.equal(redact('https://user:pass@rpc.example.test'), 'https://rpc.example.test/…')
  assert.equal(redact('https://user@rpc.example.test'), 'https://rpc.example.test/…')
})

test('redact shows a fixed placeholder for malformed or non-http(s) input', () => {
  for (const input of ['', 'not a url', 'lb.drpc.live/key', 'wss://host-key.example.test/key', 'custom://host-key/key', 'drpc:key']) {
    assert.equal(redact(input), '<invalid RPC URL>', input)
  }
})

test('redactUrlsIn masks every http(s) URL inside a message and leaves the rest', () => {
  const message = 'server response 401 Unauthorized (request={  }, info={ "requestUrl": "https://lb.drpc.live/path-key?apikey=query-key", "responseStatus": "401" }) after HTTPS://User:Pass@Fallback.Example.Test/fallback-key tried'
  const masked = redactUrlsIn(message)
  assert.equal(masked, 'server response 401 Unauthorized (request={  }, info={ "requestUrl": "https://lb.drpc.live/…", "responseStatus": "401" }) after https://fallback.example.test/… tried')
  assert.equal(redactUrlsIn('no answer from the chain'), 'no answer from the chain')
})

test('moves to the next endpoint when a response keeps trickling in past the deadline', { timeout: 30_000 }, async (t) => {
  // Every response starts but never finishes: a byte arrives every 200 ms, so the socket never goes quiet.
  const trickles: ReturnType<typeof setInterval>[] = []
  const stalled = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    trickles.push(setInterval(() => res.write(' '), 200))
  })
  await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    trickles.forEach(clearInterval)
    stalled.closeAllConnections()
    stalled.close()
  })
  const rpc = await startFakeChainRpc()
  t.after(() => rpc.close())
  const address = stalled.address()
  assert.ok(address && typeof address === 'object')
  const provider = new ChainRpcProvider([`http://127.0.0.1:${address.port}`, rpc.url], 8453)
  t.after(() => provider.destroy())

  const startedAt = Date.now()
  assert.equal(await provider.send('eth_getCode', [addresses[0], 'latest']), '0x6080604052')
  assert.ok(Date.now() - startedAt < 15_000, 'the stalled endpoint is given up at its 10 s deadline')
})

test('sends credentials in an RPC URL as Basic auth', async (t) => {
  const seen: Array<string | undefined> = []
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x100' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const provider = new ChainRpcProvider([`http://rpc-user:p%40ss@127.0.0.1:${address.port}`], 8453)
  t.after(() => provider.destroy())

  assert.equal(await provider.send('eth_blockNumber', []), '0x100')
  assert.deepEqual(seen, [`Basic ${Buffer.from('rpc-user:p@ss').toString('base64')}`])
})

test('never follows a redirect: the endpoint is skipped and the RPC body is not resent', async (t) => {
  let redirected = 0
  const target = createServer((_req, res) => { redirected += 1; res.end('{}') })
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  t.after(() => target.close())
  const targetAddress = target.address()
  assert.ok(targetAddress && typeof targetAddress === 'object')
  const redirecting = createServer((_req, res) => {
    res.writeHead(307, { location: `http://127.0.0.1:${targetAddress.port}/` })
    res.end()
  })
  await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve))
  t.after(() => redirecting.close())
  const address = redirecting.address()
  assert.ok(address && typeof address === 'object')
  const rpc = await startFakeChainRpc()
  t.after(() => rpc.close())
  const provider = new ChainRpcProvider([`http://127.0.0.1:${address.port}`, rpc.url], 8453)
  t.after(() => provider.destroy())

  assert.equal(await provider.send('eth_getCode', [addresses[0], 'latest']), '0x6080604052')
  assert.equal(redirected, 0)
})

test('a fallback answering HTTP 404 is skipped for the next one', async (t) => {
  const asked: string[] = []
  const transport: RpcTransport = async (url, body) => {
    const request = JSON.parse(body) as { id: number; method: string }
    asked.push(`${request.method} ${url}`)
    if (url.includes('primary')) return { status: 503, body: null }
    if (url.includes('runtime')) return { status: 404, body: null }
    return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: request.method === 'eth_chainId' ? '0x2105' : '0x2a' } }
  }
  const provider = new ChainRpcProvider(['https://primary.example.test', 'https://runtime.example.test/v2/example-key', 'https://configured.example.test'], 8453, { transport })
  t.after(() => provider.destroy())

  assert.equal(await provider.getBalance(addresses[0]!), 42n)
  assert.deepEqual(asked, [
    'eth_getBalance https://primary.example.test',
    'eth_chainId https://runtime.example.test/v2/example-key',
    'eth_chainId https://configured.example.test',
    'eth_getBalance https://configured.example.test',
  ])
  asked.length = 0
  assert.equal(await provider.getBalance(addresses[1]!), 42n)
  assert.deepEqual(asked, ['eth_getBalance https://configured.example.test'], 'the 404 fallback backs off like a failing one')
})

test('errors name a fallback by its position, never by its URL', async (t) => {
  const statuses = [404, 400, 503]
  for (const status of statuses) {
    const transport: RpcTransport = async (url, body) => {
      const request = JSON.parse(body) as { id: number; method: string }
      if (url.includes('primary')) return { status: 503, body: null }
      if (request.method === 'eth_chainId') return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: '0x2105' } }
      return { status, body: null }
    }
    const provider = new ChainRpcProvider(['https://primary.example.test/v2/primary-key', 'https://private-fallback.example.test/v2/example-key'], 8453, { transport })
    t.after(() => provider.destroy())
    await assert.rejects(provider.getBalance(addresses[0]!), (error: unknown) => {
      const message = String((error as Error).message)
      assert.ok(!message.includes('private-fallback'), `${status}: ${message}`)
      assert.match(message, /RPC fallback 1 responded with HTTP/)
      return true
    })
  }
  const failing: RpcTransport = async (url) => { throw new Error(`connect ECONNREFUSED ${url}`) }
  const provider = new ChainRpcProvider(['https://private-fallback.example.test/v2/example-key', 'https://private-fallback-b.example.test/v2/example-key'], 8453, { transport: failing })
  t.after(() => provider.destroy())
  await assert.rejects(provider.getBalance(addresses[0]!), (error: unknown) => {
    const message = String((error as Error).message)
    assert.ok(!message.includes('example-key') && !message.includes('private-fallback-b'), message)
    assert.match(message, /RPC fallback 1 did not answer/)
    return true
  })
})

test('a refuel failure on a secret fallback reaches the event without the fallback URL', async (t) => {
  const transport: RpcTransport = async (url) => (url.includes('primary') ? { status: 503, body: null } : { status: 404, body: null })
  const provider = new ChainRpcProvider(['https://primary.example.test', 'https://private-fallback.example.test/v2/example-key'], 8453, { transport })
  t.after(() => provider.destroy())
  const events: GasRefuelEvent[] = []
  const refueler = new GasAutoRefueler({
    address: addresses[0]!,
    triggerBalanceWei: 10n,
    swapper: {
      usdcBalance: (address) => provider.getBalance(address),
      maxSwapCostWei: async () => 1n,
      quote: async () => 1n,
      swap: async () => '0x',
    },
    onEvent: (event) => { events.push(event) },
  })
  t.after(() => refueler.stop())

  await refueler.onBalance(1n)
  assert.equal(events.length, 1)
  const event = events[0]!
  assert.ok(event.status === 'failed')
  assert.doesNotMatch(event.error, /private-fallback/)
})

test('a fallback on another chain is skipped for a later one on the configured chain', async (t) => {
  const asked: string[] = []
  const transport: RpcTransport = async (url, body) => {
    const request = JSON.parse(body) as { id: number; method: string }
    asked.push(`${request.method} ${url}`)
    if (url.includes('primary')) return { status: 503, body: null }
    const chainId = url.includes('other-chain') ? '0x1' : '0x2105'
    return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: request.method === 'eth_chainId' ? chainId : url.includes('other-chain') ? '0x0' : '0x2a' } }
  }
  const provider = new ChainRpcProvider(['https://primary.example.test', 'https://other-chain.example.test/v2/example-key', 'https://base.example.test'], 8453, { transport })
  t.after(() => provider.destroy())

  assert.equal(await provider.getBalance(addresses[0]!), 42n)
  assert.ok(!asked.includes('eth_getBalance https://other-chain.example.test/v2/example-key'), 'never read from the wrong chain')
  asked.length = 0
  assert.equal(await provider.getBalance(addresses[1]!), 42n)
  assert.deepEqual(asked, ['eth_getBalance https://base.example.test'], 'each fallback is checked once')

  const alone = new ChainRpcProvider(['https://primary.example.test', 'https://other-chain.example.test/v2/example-key'], 8453, { transport })
  t.after(() => alone.destroy())
  await assert.rejects(alone.getBalance(addresses[0]!), (error: unknown) => {
    const message = String((error as Error).message)
    assert.match(message, /RPC fallback 1 is on another chain/)
    assert.ok(!message.includes('other-chain'), message)
    return true
  })
})

test('reads that share a failed chain check back the fallback off once', async (t) => {
  const now = 1_000_000
  let release!: () => void
  const probeDone = new Promise<void>((resolve) => { release = resolve })
  let probes = 0
  const transport: RpcTransport = async (url, body) => {
    const request = JSON.parse(body) as { method: string }
    if (url.includes('primary')) return { status: 503, body: null, retryAfterMs: 10_000 }
    if (request.method === 'eth_chainId') {
      probes++
      await probeDone
      return { status: 503, body: null }
    }
    throw new Error('a read reached a fallback whose chain check failed')
  }
  const provider = new ChainRpcProvider(['https://primary.example.test', 'https://fallback.example.test'], 8453, { transport, now: () => now, random: () => 0, backoffBaseMs: 2_000, batchWindowMs: null })
  t.after(() => provider.destroy())

  const reads = addresses.slice(0, 4).map((address) => provider.getBalance(address))
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()
  const settled = await Promise.allSettled(reads)
  assert.ok(settled.every((result) => result.status === 'rejected'))
  assert.equal(probes, 1, 'one shared eth_chainId')
  assert.equal(provider.unavailableUntil, now + 1_000, 'the first-failure back-off, not one per waiting read')
})
