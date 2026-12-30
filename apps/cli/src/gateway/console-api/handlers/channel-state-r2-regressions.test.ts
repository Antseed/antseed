import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import type { AntsChainConfig } from '@antseed/ants'
import { AbiCoder, Interface, JsonRpcProvider } from 'ethers'
import { ChainRpcProvider, resetSharedChainProviders } from '../../../proxy/chain-rpc.js'
import { ChannelStateReader } from '../../channel-states.js'
import { channelsContract, markFinal, readChannelStates } from './wallet-chain.js'
import { balanceBeside, type ChannelChainState } from './wallet-mapping.js'

const DEPOSITS = `0x${'d1'.repeat(20)}`
const REGISTRY = `0x${'e1'.repeat(20)}`
const CANONICAL = `0x${'c1'.repeat(20)}`
const LEGACY_CHANNELS = `0x${'c0'.repeat(20)}`
const SELLER_CONTRACT = `0x${'c2'.repeat(20)}`
const SELLER = `0x${'51'.repeat(20)}`
const FACADE_SELLER = `0x${'f1'.repeat(20)}`
const BUYER = `0x${'b1'.repeat(20)}`
const ZERO32 = `0x${'00'.repeat(32)}`

const ABI = new Interface([
  'function registry() view returns (address)',
  'function channels() view returns (address)',
  'function channelsContract() view returns (address)',
  'function channelsAddress() view returns (address)',
  'function getBuyerBalance(address buyer) view returns (uint256 available, uint256 reserved, uint256 lastActivity)',
  'function channels(bytes32) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)',
])
const MULTICALL = new Interface([
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[])',
])
const TIME = new Interface(['function getCurrentBlockTimestamp() view returns (uint256)'])

const SEL_REGISTRY = ABI.getFunction('registry')!.selector
const SEL_REG_CHANNELS = ABI.getFunction('channels()')!.selector
const SEL_LEGACY_CHANNELS = ABI.getFunction('channelsContract')!.selector
const SEL_CHANNELS_ADDR = ABI.getFunction('channelsAddress')!.selector
const SEL_BALANCE = ABI.getFunction('getBuyerBalance')!.selector
const SEL_CHANNELS = ABI.getFunction('channels(bytes32)')!.selector
const SEL_AGG3 = MULTICALL.getFunction('aggregate3')!.selector
const SEL_TIME = TIME.getFunction('getCurrentBlockTimestamp')!.selector

const cid = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`

function encodeChannel(fields: { deposit?: bigint; settled?: bigint; closeRequestedAt?: bigint; status?: number; seller?: string } = {}): string {
  return ABI.encodeFunctionResult('channels(bytes32)', [
    BUYER,
    fields.seller ?? SELLER,
    fields.deposit ?? 0n,
    fields.settled ?? 0n,
    ZERO32,
    0n,
    0n,
    fields.closeRequestedAt ?? 0n,
    fields.status ?? 0,
  ])
}

function validBlock(numberHex: string, timestamp: number): Record<string, unknown> {
  return {
    number: numberHex,
    hash: `0x${'ab'.repeat(32)}`,
    parentHash: `0x${'cd'.repeat(32)}`,
    nonce: '0x0000000000000000',
    sha3Uncles: ZERO32,
    logsBloom: `0x${'00'.repeat(256)}`,
    transactionsRoot: ZERO32,
    stateRoot: ZERO32,
    receiptsRoot: ZERO32,
    miner: `0x${'00'.repeat(20)}`,
    difficulty: '0x0',
    extraData: '0x',
    gasLimit: '0x1c9c380',
    gasUsed: '0x0',
    timestamp: `0x${timestamp.toString(16)}`,
    transactions: [],
    uncles: [],
    baseFeePerGas: '0x1',
  }
}

interface RpcReply {
  status?: number
  headers?: Record<string, string>
  result?: unknown
  error?: { code: number; message: string; data?: string }
  drop?: boolean
}

async function startRpc(
  context: TestContext,
  handler: (rpc: { id: number; method: string; params?: unknown[] }) => Promise<RpcReply> | RpcReply,
): Promise<string> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      void (async () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] }
        const out = await handler(rpc)
        if (out.drop) {
          res.socket?.destroy()
          return
        }
        res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers ?? {}) })
        if (out.error) res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: out.error }))
        else res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: out.result }))
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => { server.close(); server.closeAllConnections() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test('an open channel past its deadline stays as the contract in use had it when a later read misses it', async (context) => {
  const deadline = 1_700_000_000
  const afterDeadline = deadline + 3_600
  let mode: 'healthy' | 'lagging' = 'healthy'
  const url = await startRpc(context, (rpc) => {
    if (rpc.method === 'eth_chainId') return { result: '0x2105' }
    if (rpc.method === 'eth_getCode') return { result: '0x01' }
    if (rpc.method === 'eth_call') {
      const [{ data }, blockTag] = rpc.params as [{ data: string }, string?]
      if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
      if (data.startsWith(SEL_AGG3)) {
        const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ target: string; callData: string }>]
        return {
          result: MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ target, callData }) => {
            if (callData === SEL_TIME) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [BigInt(afterDeadline)])]
            if (callData === SEL_CHANNELS_ADDR) return [true, ABI.encodeFunctionResult('channelsAddress', [SELLER_CONTRACT])]
            if (target.toLowerCase() === CANONICAL) {
              return [true, mode === 'healthy' || blockTag === 'finalized' ? encodeChannel({ seller: FACADE_SELLER, deposit: 25_000_000n, status: 1 }) : encodeChannel({ status: 0 })]
            }
            return [true, encodeChannel({ seller: FACADE_SELLER, deposit: 25_000_000n, settled: 25_000_000n, status: 2 })]
          })]),
        }
      }
    }
    return { result: '0x' }
  })
  const provider = new ChainRpcProvider([url], 8453, { requestsPerSecond: 1000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig
  const reader = new ChannelStateReader((c, ids, sellers, onRead) => readChannelStates(c, ids, sellers, provider, onRead).then((s) => markFinal(c, s, provider)), () => afterDeadline * 1000)
  const body = { channels: [{ channelId: cid(6), seller: FACADE_SELLER, status: 'active', deadline }] }

  const first = await reader.read(body, async () => chain)
  assert.equal(first.states.get(cid(6))?.status, 1)

  mode = 'lagging'
  reader.expire()
  const second = await reader.read(body, async () => chain)
  assert.equal(second.confirmed, false)
  assert.equal(second.states.get(cid(6))?.status, 1)
  assert.equal(second.states.get(cid(6))?.contract?.toLowerCase(), CANONICAL)
})

test('ChannelStateReader and markFinal do not drop an open canonical channel past its deadline when finalized still holds it open', async (context) => {
  const deadline = 1_700_000_000
  const afterDeadline = deadline + 3_600
  let mode: 'healthy' | 'stale-latest' | 'down' = 'healthy'
  const url = await startRpc(context, (rpc) => {
    if (rpc.method === 'eth_chainId') return { result: '0x2105' }
    if (rpc.method === 'eth_getCode') return { result: '0x' }
    if (mode === 'down') return { status: 503, error: { code: -32000, message: 'service unavailable' } }
    if (rpc.method === 'eth_getBlockByNumber') return { result: validBlock('0x64', afterDeadline) }
    if (rpc.method === 'eth_call') {
      const [{ data }, blockTag = 'latest'] = rpc.params as [{ data: string }, string?]
      if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
      if (data.startsWith(SEL_CHANNELS)) {
        if (mode === 'healthy' || blockTag === 'finalized') return { result: encodeChannel({ deposit: 50_000_000n, status: 1 }) }
        return { result: encodeChannel({ status: 0 }) }
      }
    }
    return { result: '0x' }
  })
  const provider = new ChainRpcProvider([url], 8453, { requestsPerSecond: 1000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-local', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig
  const reader = new ChannelStateReader((c, ids, sellers, onRead) => readChannelStates(c, ids, sellers, provider, onRead).then((s) => markFinal(c, s, provider)), () => afterDeadline * 1000)
  const body = { channels: [{ channelId: cid(7), seller: SELLER, status: 'active', deadline }] }

  const first = await reader.read(body, async () => chain)
  assert.equal(first.states.get(cid(7))?.deposit, 50_000_000n)

  mode = 'stale-latest'
  reader.expire()
  const second = await reader.read(body, async () => chain)
  assert.equal(second.confirmed, false)
  assert.equal(second.states.get(cid(7))?.status, 1)

  mode = 'down'
  reader.expire()
  const third = await reader.read(body, async () => chain)
  assert.equal(third.states.get(cid(7))?.deposit, 50_000_000n)
})

test('readChannelStates without Multicall3 does not stamp a coalesced deposits balance onto a channel read from an earlier block', async (context) => {
  let block = 100
  const url = await startRpc(context, (rpc) => {
    if (rpc.method === 'eth_chainId') return { result: '0x2105' }
    if (rpc.method === 'eth_getCode') return { result: '0x' }
    if (rpc.method === 'eth_getBlockByNumber') return { result: validBlock('0x64', 1_700_000_100) }
    if (rpc.method === 'eth_call') {
      const [{ data }] = rpc.params as [{ data: string }]
      if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
      if (data.startsWith(SEL_CHANNELS)) {
        const current = block
        block = 101
        return { result: current === 100 ? encodeChannel({ deposit: 5_000_000n, settled: 0n, status: 1 }) : encodeChannel({ deposit: 10_000_000n, settled: 5_000_000n, status: 1 }) }
      }
      if (data.startsWith(SEL_BALANCE)) {
        return { result: ABI.encodeFunctionResult('getBuyerBalance', block === 100 ? [10_000_000n, 5_000_000n, 1000n] : [5_000_000n, 5_000_000n, 1002n]) }
      }
    }
    return { result: '0x' }
  })
  const provider = new ChainRpcProvider([url], 8453, { requestsPerSecond: 1000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-local', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig

  const states = await readChannelStates(chain, [cid(1)], new Map(), provider, undefined, BUYER)
  assert.equal(states.get(cid(1))?.deposit, 5_000_000n)
  assert.equal(balanceBeside(states), 'unknown')
})

test('readChannelStates without Multicall3 does not stamp a balance when concurrent channel reads finish out of order', async (context) => {
  const url = await startRpc(context, async (rpc) => {
    if (rpc.method === 'eth_chainId') return { result: '0x2105' }
    if (rpc.method === 'eth_getCode') return { result: '0x' }
    if (rpc.method === 'eth_getBlockByNumber') return { result: validBlock('0x64', 1_700_000_100) }
    if (rpc.method === 'eth_call') {
      const [{ data }] = rpc.params as [{ data: string }]
      if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
      if (data.startsWith(SEL_BALANCE)) return { result: ABI.encodeFunctionResult('getBuyerBalance', [10_000_000n, 5_000_000n, 1000n]) }
      if (data.startsWith(SEL_CHANNELS)) {
        const [channelId] = ABI.decodeFunctionData('channels(bytes32)', data) as unknown as [string]
        if (channelId === cid(1)) {
          await new Promise((resolve) => setTimeout(resolve, 60))
          return { result: encodeChannel({ deposit: 10_000_000n, settled: 5_000_000n, status: 1 }) }
        }
        return { result: encodeChannel({ status: 2 }) }
      }
    }
    return { result: '0x' }
  })
  const provider = new ChainRpcProvider([url], 8453, { batchWindowMs: null, requestsPerSecond: 1000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-local', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig

  const states = await readChannelStates(chain, [cid(1), cid(2), cid(3), cid(4), cid(5)], new Map(), provider, undefined, BUYER)
  assert.equal(states.get(cid(1))?.deposit, 10_000_000n)
  assert.equal(balanceBeside(states), 'unknown')
})

test('readChannelStates does not stamp outer-chunk balance onto middle chunks when HTTP 413 splits a Multicall3 read across replica skew', async (context) => {
  let okChunkIndex = 0
  const url = await startRpc(context, (rpc) => {
    if (rpc.method === 'eth_chainId') return { result: '0x2105' }
    if (rpc.method === 'eth_getCode') return { result: '0x01' }
    if (rpc.method === 'eth_call') {
      const [{ data }] = rpc.params as [{ data: string }]
      if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
      if (data.startsWith(SEL_AGG3)) {
        const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>]
        if (calls.length > 50) return { status: 413, error: { code: -32000, message: 'Content Too Large' } }
        const replicaB = okChunkIndex++ === 1
        const ts = replicaB ? 1002n : 1000n
        return {
          result: MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ callData }) => {
            if (callData === SEL_TIME) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [ts])]
            if (callData.startsWith(SEL_BALANCE)) {
              return [true, ABI.encodeFunctionResult('getBuyerBalance', replicaB ? [5_000_000n, 5_000_000n, 1002n] : [10_000_000n, 5_000_000n, 1000n])]
            }
            if (!callData.startsWith(SEL_CHANNELS)) return [false, '0x']
            const [channelId] = ABI.decodeFunctionData('channels(bytes32)', callData) as unknown as [string]
            if (channelId === cid(26)) {
              return [true, encodeChannel(replicaB ? { deposit: 10_000_000n, settled: 5_000_000n, status: 1 } : { deposit: 5_000_000n, settled: 0n, status: 1 })]
            }
            return [true, encodeChannel({ status: 2 })]
          })]),
        }
      }
    }
    return { result: '0x' }
  })
  const provider = new ChainRpcProvider([url], 8453, { requestsPerSecond: 1000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig

  const states = await readChannelStates(chain, Array.from({ length: 80 }, (_, index) => cid(index + 1)), new Map(), provider, undefined, BUYER)
  assert.equal(states.get(cid(26))?.deposit, 10_000_000n)
  assert.equal(balanceBeside(states), 'unknown')
})

test('balanceBeside distinguishes deposits snapshots whose available and reserved match after a top-up plus deposit changes lastActivity', async (context) => {
  let snapshot: { lastActivity: bigint; deposit: bigint; settled: bigint; ts: bigint } = {
    lastActivity: 1000n, deposit: 5_000_000n, settled: 0n, ts: 1000n,
  }
  const url = await startRpc(context, (rpc) => {
    if (rpc.method === 'eth_chainId') return { result: '0x2105' }
    if (rpc.method === 'eth_getCode') return { result: '0x01' }
    if (rpc.method === 'eth_call') {
      const [{ data }] = rpc.params as [{ data: string }]
      if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
      if (data.startsWith(SEL_AGG3)) {
        const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>]
        return {
          result: MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ callData }) => {
            if (callData === SEL_TIME) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [snapshot.ts])]
            if (callData.startsWith(SEL_BALANCE)) return [true, ABI.encodeFunctionResult('getBuyerBalance', [10_000_000n, 5_000_000n, snapshot.lastActivity])]
            return [true, encodeChannel({ deposit: snapshot.deposit, settled: snapshot.settled, status: 1 })]
          })]),
        }
      }
    }
    return { result: '0x' }
  })
  const provider = new ChainRpcProvider([url], 8453, { requestsPerSecond: 1000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig

  const before = balanceBeside(await readChannelStates(chain, [cid(1)], new Map(), provider, undefined, BUYER))
  snapshot = { lastActivity: 1016n, deposit: 10_000_000n, settled: 5_000_000n, ts: 1016n }
  const after = balanceBeside(await readChannelStates(chain, [cid(1)], new Map(), provider, undefined, BUYER))

  assert.ok(before && before !== 'unknown')
  assert.ok(after && after !== 'unknown')
  assert.notEqual(before, after)
})

test('markFinal retries finalized reads after a fallback rate limit behind a primary HTTP 403 refusal', async (context) => {
  resetSharedChainProviders()
  context.after(() => resetSharedChainProviders())
  let fallbackRateLimited = true
  const serve = (isPrimary: boolean) => (rpc: { id: number; method: string; params?: unknown[] }): RpcReply => {
    if (rpc.method === 'eth_chainId') return { result: '0x2105' }
    if (rpc.method === 'eth_getCode') return { result: '0x01' }
    if (rpc.method === 'eth_call') {
      const [{ data }, blockTag = 'latest'] = rpc.params as [{ data: string }, string?]
      if (blockTag === 'finalized') {
        if (isPrimary) return { status: 403, error: { code: -32000, message: 'archive access denied' } }
        if (fallbackRateLimited) return { status: 429, headers: { 'retry-after': '0' }, error: { code: -32005, message: 'rate limited' } }
      }
      if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
      if (data.startsWith(SEL_AGG3)) {
        const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>]
        return {
          result: MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ callData }) => (
            callData === SEL_TIME ? [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_100n])] : [true, encodeChannel({ deposit: 5_000_000n, settled: 5_000_000n, status: 2 })]
          ))]),
        }
      }
    }
    return { result: '0x' }
  }
  const primaryUrl = await startRpc(context, serve(true))
  const fallbackUrl = await startRpc(context, serve(false))
  let now = 1_700_000_000_000
  const provider = new ChainRpcProvider([primaryUrl, fallbackUrl], 8453, { now: () => now, random: () => 0, backoffBaseMs: 100, backoffMaxMs: 1000, requestsPerSecond: 1000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: primaryUrl, fallbackRpcUrls: [fallbackUrl], depositsContractAddress: DEPOSITS } as AntsChainConfig

  const first = await markFinal(chain, await readChannelStates(chain, [cid(1)], new Map(), provider), provider)
  assert.equal(first.get(cid(1))?.final, undefined)

  now += 5_000
  fallbackRateLimited = false
  const second = await markFinal(chain, await readChannelStates(chain, [cid(1)], new Map(), provider), provider)
  assert.equal(second.get(cid(1))?.final, true)
})

test('markFinal retries finalized reads after a transient HTTP 503 or connection drop on an archive RPC', async (context) => {
  for (const fault of ['503', 'drop'] as const) {
    let failing = true
    const url = await startRpc(context, (rpc) => {
      if (rpc.method === 'eth_chainId') return { result: '0x2105' }
      if (rpc.method === 'eth_getCode') return { result: '0x01' }
      if (rpc.method === 'eth_call') {
        const [{ data }, blockTag = 'latest'] = rpc.params as [{ data: string }, string?]
        if (blockTag === 'finalized' && failing) {
          if (fault === 'drop') return { drop: true }
          return { status: 503, error: { code: -32000, message: 'service unavailable' } }
        }
        if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
        if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
        if (data.startsWith(SEL_AGG3)) {
          const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>]
          return {
            result: MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ callData }) => (
              callData === SEL_TIME ? [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_100n])] : [true, encodeChannel({ deposit: 5_000_000n, settled: 5_000_000n, status: 2 })]
            ))]),
          }
        }
      }
      return { result: '0x' }
    })
    const provider = new ChainRpcProvider([url], 8453, { requestsPerSecond: 1000 })
    context.after(() => provider.destroy())
    const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig

    const first = await markFinal(chain, await readChannelStates(chain, [cid(1)], new Map(), provider), provider)
    assert.equal(first.get(cid(1))?.final, undefined)

    failing = false
    const second = await markFinal(chain, await readChannelStates(chain, [cid(1)], new Map(), provider), provider)
    assert.equal(second.get(cid(1))?.final, true, `finalized should recover after transient ${fault}`)
  }
})

test('ChannelStateReader launches a fresh read when expire() fires while an earlier pass is in flight', async () => {
  let readCount = 0
  let onChainStatus = 1
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

  const reader = new ChannelStateReader(async (_chain, ids, _sellers, onRead) => {
    readCount++
    const observed = onChainStatus
    if (readCount === 1) await firstGate
    const states = new Map<string, ChannelChainState>(ids.map((id) => [id, { contract: CANONICAL, deposit: 5_000_000n, settled: 0n, closeRequestedAt: 0n, status: observed }]))
    onRead(states)
    return states
  }, () => 1_700_000_000_000)

  const body = { channels: [{ channelId: cid(1), seller: SELLER, status: 'active', deadline: 1_700_000_500 }] }
  const first = reader.read(body, async () => ({}) as AntsChainConfig)
  await new Promise((resolve) => setTimeout(resolve, 10))
  onChainStatus = 2
  reader.expire()
  const fresh = reader.read(body, async () => ({}) as AntsChainConfig)
  await new Promise((resolve) => setTimeout(resolve, 20))
  releaseFirst()
  await first
  const result = await fresh

  assert.equal(result.confirmed, true)
  assert.equal(result.states.get(cid(1))?.status, 2)
})

test('ChannelStateReader does not block fresh reads of later parts while slow seller-contract lookups finish in Part 0', async (context) => {
  let part1Status = 1
  const url = await startRpc(context, async (rpc) => {
    if (rpc.method === 'eth_chainId') return { result: '0x2105' }
    if (rpc.method === 'eth_getCode') return { result: '0x01' }
    if (rpc.method === 'eth_call') {
      const [{ data }] = rpc.params as [{ data: string }]
      if (data === SEL_REGISTRY) return { result: ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return { result: ABI.encodeFunctionResult('channels()', [CANONICAL]) }
      if (data.startsWith(SEL_AGG3)) {
        const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ target: string; callData: string }>]
        const isSellerContract = [...calls].some(({ target }) => target.toLowerCase().startsWith('0x0000000000000000000000000000000000000e'))
        if (isSellerContract) {
          await new Promise((resolve) => setTimeout(resolve, 150))
          return {
            result: MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ callData }) => (
              callData === SEL_TIME ? [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_010n])] : [true, encodeChannel({ status: 0 })]
            ))]),
          }
        }
        return {
          result: MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ target, callData }) => {
            if (callData === SEL_TIME) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_010n])]
            if (callData === SEL_CHANNELS_ADDR) return [true, ABI.encodeFunctionResult('channelsAddress', [`0x0000000000000000000000000000000000000e${target.toLowerCase().slice(-2)}`])]
            const [channelId] = ABI.decodeFunctionData('channels(bytes32)', callData) as unknown as [string]
            const n = Number.parseInt(channelId.slice(-4), 16)
            if (n <= 12) return [true, encodeChannel({ status: 0 })]
            if (n === 81) return [true, encodeChannel({ deposit: 5_000_000n, status: part1Status })]
            return [true, encodeChannel({ deposit: 1_000_000n, settled: 1_000_000n, status: 2 })]
          })]),
        }
      }
    }
    return { result: '0x' }
  })
  const provider = new ChainRpcProvider([url], 8453, { requestsPerSecond: 1000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig
  const reader = new ChannelStateReader((c, ids, sellers, onRead) => readChannelStates(c, ids, sellers, provider, onRead).then((s) => markFinal(c, s, provider)), () => 1_700_000_010_000)
  const body = {
    channels: Array.from({ length: 81 }, (_, index) => ({
      channelId: cid(index + 1),
      seller: index < 12 ? `0x${(0x80 + index).toString(16).padStart(40, '0')}` : SELLER,
      status: index < 12 || index === 80 ? 'active' : 'settled',
      deadline: 1_700_000_500,
    })),
  }

  const first = reader.read(body, async () => chain)
  await new Promise((resolve) => setTimeout(resolve, 80))
  part1Status = 2
  reader.expire()
  const fresh = await reader.read(body, async () => chain)
  await first

  assert.equal(fresh.states.get(cid(81))?.status, 2)
})

test('channelsContract does not fall back to deposits.channelsContract() on custom reverts, malformed non-empty BAD_DATA, or -32000 errors mentioning revert', async (context) => {
  const pausedErrorData = `0x08c379a0${AbiCoder.defaultAbiCoder().encode(['string'], ['ContractPaused']).slice(2)}`
  const cases: Array<{ label: string; registryReply: RpcReply }> = [
    { label: 'custom revert selector', registryReply: { error: { code: 3, message: 'execution reverted', data: '0x990a094b' } } },
    { label: 'Error(string) revert', registryReply: { error: { code: 3, message: 'execution reverted: ContractPaused', data: pausedErrorData } } },
    { label: 'malformed non-empty return data', registryReply: { result: '0x1234' } },
    { label: '-32000 message mentioning revert', registryReply: { error: { code: -32000, message: 'cannot revert state: trie node missing' } } },
    { label: '-32000 execution reverted: out of gas', registryReply: { error: { code: -32000, message: 'execution reverted: out of gas' } } },
  ]

  for (const { label, registryReply } of cases) {
    let legacyCalls = 0
    const url = await startRpc(context, (rpc) => {
      if (rpc.method === 'eth_chainId') return { result: '0x2105' }
      if (rpc.method === 'eth_call') {
        const [{ data }] = rpc.params as [{ data: string }]
        if (data === SEL_REGISTRY) return registryReply
        if (data === SEL_LEGACY_CHANNELS) {
          legacyCalls++
          return { result: ABI.encodeFunctionResult('channelsContract', [LEGACY_CHANNELS]) }
        }
      }
      return { result: '0x' }
    })
    const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: url, depositsContractAddress: DEPOSITS } as AntsChainConfig
    for (const provider of [
      new ChainRpcProvider([url], 8453, { requestsPerSecond: 1000 }),
      new JsonRpcProvider(url, 8453, { staticNetwork: true, batchMaxCount: 1 }),
    ]) {
      context.after(() => provider.destroy())
      await assert.rejects(channelsContract(chain, provider), `${label} must reject instead of falling back`)
    }
    assert.equal(legacyCalls, 0, `${label} must not query deposits.channelsContract()`)
  }
})
