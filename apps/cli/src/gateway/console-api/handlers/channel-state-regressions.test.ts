import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import type { AntsChainConfig } from '@antseed/ants'
import { ChannelsClient } from '@antseed/node'
import { AbiCoder, Interface, ZeroAddress, type AbstractProvider } from 'ethers'
import { registerBuyerChannelsCommand } from '../../../cli/commands/buyer/channels.js'
import { buyerCommandHarness, onChain } from '../../../cli/commands/buyer/test-helpers.js'
import { ChainRpcProvider, resetSharedChainProviders } from '../../../proxy/chain-rpc.js'
import { ChannelStateReader } from '../../channel-states.js'
import { pendingSpend as keyPendingSpend } from '../../key-wallet.js'
import { channelsContract, inParts, markFinal, readChannelStates } from './wallet-chain.js'
import type { ChannelChainState } from './wallet-mapping.js'

const DEPOSITS = `0x${'d1'.repeat(20)}`
const REGISTRY = `0x${'e1'.repeat(20)}`
const CANONICAL = `0x${'c1'.repeat(20)}`
const SELLER_CONTRACT = `0x${'c2'.repeat(20)}`
const SELLER = `0x${'51'.repeat(20)}`
const BUYER = `0x${'b1'.repeat(20)}`
const HASH = `0x${'00'.repeat(32)}`

const ABI = new Interface([
  'function registry() view returns (address)',
  'function channels() view returns (address)',
  'function channelsContract() view returns (address)',
  'function channelsAddress() view returns (address)',
  'function getOperator(address) view returns (address)',
  'function channels(bytes32) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)',
])
const MULTICALL = new Interface([
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[])',
])
const TIME = new Interface(['function getCurrentBlockTimestamp() view returns (uint256)'])

const SEL_CHANNELS = ABI.getFunction('channels(bytes32)')!.selector
const SEL_AGG3 = MULTICALL.getFunction('aggregate3')!.selector
const SEL_TIME = TIME.getFunction('getCurrentBlockTimestamp')!.selector
const SEL_REGISTRY = ABI.getFunction('registry')!.selector
const SEL_REG_CHANNELS = ABI.getFunction('channels()')!.selector
const SEL_CHANNELS_ADDR = ABI.getFunction('channelsAddress')!.selector
const SEL_GET_OP = ABI.getFunction('getOperator')!.selector

const cid = (n: number): string => `0x${(n + 1).toString(16).padStart(64, '0')}`

async function listen(context: TestContext, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => { server.close(); server.closeAllConnections() })
  return (server.address() as AddressInfo).port
}

test('markFinal does not trip shared provider backoff on HTTP 403 finalized reads or drop later channel batches', async (context) => {
  resetSharedChainProviders()
  context.after(() => resetSharedChainProviders())
  const lockedId = cid(350)
  const rows = Array.from({ length: 400 }, (_, i) => ({
    channelId: cid(i),
    seller: SELLER,
    status: i === 350 ? 'ghost' : 'settled',
    deadline: 1_700_000_000,
  }))
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
      const { id, method, params = [] } = JSON.parse(Buffer.concat(chunks).toString()) as { id: number; method: string; params?: unknown[] }
      if (method === 'eth_chainId') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x2105' })); return }
      if (method === 'eth_getCode') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x6001' })); return }
      if (method === 'eth_call') {
        const [{ to, data }, blockTag = 'latest'] = params as [{ to?: string; data: string }, string?]
        if (blockTag === 'finalized') {
          res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id, error: { code: -32000, message: 'Archive requests require a personal token' },
          }))
          return
        }
        const exec = (target: string, callData: string): string | null => {
          const lower = target.toLowerCase()
          if (callData === SEL_REGISTRY && lower === DEPOSITS) return ABI.encodeFunctionResult('registry', [REGISTRY])
          if (callData === SEL_REG_CHANNELS && lower === REGISTRY) return ABI.encodeFunctionResult('channels()', [CANONICAL])
          if (callData === SEL_TIME) return TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_001_000n])
          if (callData.startsWith(SEL_GET_OP) && lower === DEPOSITS) return ABI.encodeFunctionResult('getOperator', [BUYER])
          if (callData.startsWith(SEL_CHANNELS) && lower === CANONICAL) {
            const [chId] = ABI.decodeFunctionData('channels(bytes32)', callData) as unknown as [string]
            const open = chId.toLowerCase() === lockedId
            return ABI.encodeFunctionResult('channels(bytes32)', [BUYER, SELLER, open ? 50_000_000n : 1_000_000n, 0n, HASH, 1_700_000_000n, 0n, 0n, open ? 1 : 2])
          }
          return null
        }
        if (data.startsWith(SEL_AGG3)) {
          const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ target: string; callData: string }>]
          const out = [...calls].map((c) => { const r = exec(c.target, c.callData); return r === null ? [false, '0x'] : [true, r] })
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: MULTICALL.encodeFunctionResult('aggregate3', [out]) }))
          return
        }
        const out = exec(to ?? '', data)
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id, ...(out === null ? { error: { code: 3, message: 'execution reverted', data: '0x' } } : { result: out }),
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x' }))
    })
  })
  const port = await listen(context, server)
  const now = 1_700_001_000_000
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: `http://127.0.0.1:${port}`, depositsContractAddress: DEPOSITS } as AntsChainConfig
  const provider = new ChainRpcProvider([chain.rpcUrl], 8453, { now: () => now, random: () => 0.5, requestsPerSecond: 100_000 })
  context.after(() => provider.destroy())
  const reader = new ChannelStateReader(
    async (ch, ids, sellers, onRead) => markFinal(ch, await readChannelStates(ch, ids, sellers, provider, onRead), provider),
    () => now,
  )

  const res = await reader.read({ channels: rows }, async () => chain)
  assert.equal(res.states.get(lockedId)?.status, 1)
  assert.equal(res.states.get(lockedId)?.deposit, 50_000_000n)
  const operatorRaw = await provider.call({ to: DEPOSITS, data: ABI.encodeFunctionData('getOperator', [BUYER]) })
  assert.equal(String(ABI.decodeFunctionResult('getOperator', operatorRaw)[0]).toLowerCase(), BUYER)
})

test('ChannelStateReader accepts status 0 after a dropped reserve once blockTime passes the channel deadline', async () => {
  const channelId = cid(1)
  const deadline = 1_700_000_500
  let now = 1_700_000_100_000
  let current: ChannelChainState = { status: 1, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n, contract: CANONICAL, blockTime: 1_700_000_100 }
  const reader = new ChannelStateReader(async (_chain, ids) => new Map(ids.map((id) => [id, current])), () => now)
  const body = { channels: [{ channelId, seller: SELLER, status: 'active', deadline }] }
  const chain = async (): Promise<AntsChainConfig> => ({}) as AntsChainConfig

  const first = await reader.read(body, chain)
  assert.equal(first.confirmed, true)
  assert.equal(first.states.get(channelId)?.status, 1)

  current = { status: 0, deposit: 0n, settled: 0n, closeRequestedAt: 0n, contract: CANONICAL, blockTime: deadline + 3_600 }
  now = (deadline + 3_600) * 1_000
  reader.expire()
  const second = await reader.read(body, chain)
  assert.equal(second.confirmed, true)
  assert.equal(second.states.get(channelId)?.status, 0)
})

test('readChannelStates splits an 80-channel Multicall3 batch when the provider returns HTTP 413', async (context) => {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
      const { id, method, params = [] } = JSON.parse(Buffer.concat(chunks).toString()) as { id: number; method: string; params?: unknown[] }
      if (method === 'eth_chainId') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x2105' })); return }
      if (method === 'eth_getCode') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x6001' })); return }
      if (method === 'eth_call') {
        const [{ data }] = params as [{ data: string }]
        if (data === SEL_REGISTRY) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: ABI.encodeFunctionResult('registry', [REGISTRY]) })); return }
        if (data === SEL_REG_CHANNELS) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: ABI.encodeFunctionResult('channels()', [CANONICAL]) })); return }
        if (data.startsWith(SEL_AGG3)) {
          const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>]
          if (calls.length > 100) {
            res.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Payload Too Large' } }))
            return
          }
          const out = [...calls].map((c) => (c.callData === SEL_TIME
            ? [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_100n])]
            : [true, ABI.encodeFunctionResult('channels(bytes32)', [BUYER, SELLER, 1_000_000n, 0n, HASH, 1_700_000_500n, 0n, 0n, 1])]))
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: MULTICALL.encodeFunctionResult('aggregate3', [out]) }))
          return
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x' }))
    })
  })
  const port = await listen(context, server)
  const provider = new ChainRpcProvider([`http://127.0.0.1:${port}`], 8453, { requestsPerSecond: 100_000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: `http://127.0.0.1:${port}`, depositsContractAddress: DEPOSITS } as AntsChainConfig
  const ids = Array.from({ length: 80 }, (_, i) => cid(i))

  const states = await readChannelStates(chain, ids, new Map(), provider)
  assert.equal(states.size, 80)
})

test('without Multicall3, markFinal still finalizes closed channels and readChannelStates omits empty-Multicall3 timestamp calls', async (context) => {
  let blockTimeCalls = 0
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
      const { id, method, params = [] } = JSON.parse(Buffer.concat(chunks).toString()) as { id: number; method: string; params?: unknown[] }
      if (method === 'eth_chainId') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x7a69' })); return }
      if (method === 'eth_getCode') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x' })); return }
      if (method === 'eth_call') {
        const [{ data }] = params as [{ data: string }]
        if (data === SEL_REGISTRY) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: ABI.encodeFunctionResult('registry', [REGISTRY]) })); return }
        if (data === SEL_REG_CHANNELS) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: ABI.encodeFunctionResult('channels()', [CANONICAL]) })); return }
        if (data === SEL_TIME) { blockTimeCalls += 1; res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x' })); return }
        if (data.startsWith(SEL_AGG3)) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x' })); return }
        if (data.startsWith(SEL_CHANNELS)) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            jsonrpc: '2.0', id, result: ABI.encodeFunctionResult('channels(bytes32)', [BUYER, SELLER, 1_000_000n, 0n, HASH, 1_700_000_000n, 0n, 0n, 2]),
          }))
          return
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: '0x' }))
    })
  })
  const port = await listen(context, server)
  const provider = new ChainRpcProvider([`http://127.0.0.1:${port}`], 31337, { requestsPerSecond: 100_000 })
  context.after(() => provider.destroy())
  const chain = { chainId: 'base-local', evmChainId: 31337, rpcUrl: `http://127.0.0.1:${port}`, depositsContractAddress: DEPOSITS } as AntsChainConfig
  const ids = Array.from({ length: 10 }, (_, i) => cid(i))

  const states = await markFinal(chain, await readChannelStates(chain, ids, new Map(), provider), provider)
  assert.equal(blockTimeCalls, 0)
  assert.equal([...states.values()].filter((s) => s.final).length, 10)
})

test('expired status 0 channels confirmed past their deadline at finalized are not re-read on later refreshes', async () => {
  const deadline = 1_700_000_000
  const later = deadline + 86_400
  let latestBatchCalls = 0
  const provider = {
    getCode: async () => '0x01',
    call: async ({ data, blockTag }: { data: string; blockTag?: string }) => {
      if (!data.startsWith(SEL_AGG3)) return AbiCoder.defaultAbiCoder().encode(['address'], [CANONICAL])
      if (blockTag !== 'finalized') latestBatchCalls += 1
      const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>]
      return MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map((c) => (c.callData === SEL_TIME
        ? [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [BigInt(later)])]
        : [true, ABI.encodeFunctionResult('channels(bytes32)', [BUYER, SELLER, 0n, 0n, HASH, 0n, 0n, 0n, 0])]))])
    },
  } as unknown as AbstractProvider

  let clock = later * 1_000
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: DEPOSITS } as AntsChainConfig
  const reader = new ChannelStateReader(
    async (ch, ids, sellers, onRead) => markFinal(ch, await readChannelStates(ch, ids, sellers, provider, onRead), provider),
    () => clock,
  )
  const rows = Array.from({ length: 80 }, (_, i) => ({ channelId: cid(i), seller: SELLER, status: 'ghost', deadline }))

  await reader.read({ channels: rows }, async () => chain)
  const callsAfterFirst = latestBatchCalls
  clock += 30_001
  await reader.read({ channels: rows }, async () => chain)
  assert.equal(latestBatchCalls - callsAfterFirst, 0)
})

test('ChannelStateReader keeps channels in flight until markFinal finishes and resolves channelsContract once across parts', async () => {
  let readCalls = 0
  const releaseFinal: Array<() => void> = []
  const reader = new ChannelStateReader(async (_chain, ids, _sellers, onRead) => {
    readCalls += 1
    const states = new Map<string, ChannelChainState>(ids.map((id) => [id, { status: 2, deposit: 1_000_000n, settled: 0n, closeRequestedAt: 0n, contract: CANONICAL }]))
    onRead(states)
    await new Promise<void>((resolve) => releaseFinal.push(resolve))
    for (const state of states.values()) state.final = true
    return states
  })
  const chain = async (): Promise<AntsChainConfig> => ({ chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: DEPOSITS }) as AntsChainConfig
  const body = (status: string) => ({ channels: [{ channelId: cid(0), seller: SELLER, status, deadline: 1_700_000_000 }] })

  const firstRead = reader.read(body('active'), chain)
  await new Promise((resolve) => setImmediate(resolve))
  reader.expire()
  const secondRead = reader.read(body('settled'), chain)
  await new Promise((resolve) => setImmediate(resolve))
  while (releaseFinal.length > 0) releaseFinal.shift()!()
  await Promise.all([firstRead, secondRead])
  assert.equal(readCalls, 1)

  let registryCalls = 0
  const provider = {
    getCode: async () => '0x01',
    call: async ({ data }: { data: string }) => {
      if (data === SEL_REGISTRY) { registryCalls += 1; return ABI.encodeFunctionResult('registry', [REGISTRY]) }
      if (data === SEL_REG_CHANNELS) return ABI.encodeFunctionResult('channels()', [CANONICAL])
      const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>]
      return MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map((c) => (c.callData === SEL_TIME
        ? [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_100n])]
        : [true, ABI.encodeFunctionResult('channels(bytes32)', [BUYER, SELLER, 1_000_000n, 0n, HASH, 0n, 0n, 0n, 1])]))])
    },
  } as unknown as AbstractProvider
  const ids = Array.from({ length: 240 }, (_, i) => cid(i))
  const cfg = await chain()
  await inParts(ids, async (part) => { await readChannelStates(cfg, part, new Map(), provider) })
  assert.equal(registryCalls, 1)
})

test('an answer from a seller\'s own contract does not stand in for the contract in use', async () => {
  const channelId = cid(5)
  const deadline = 1_700_003_600
  const provider = {
    getCode: async () => '0x01',
    call: async ({ data }: { data: string }) => {
      if (data === SEL_REGISTRY) return ABI.encodeFunctionResult('registry', [REGISTRY])
      if (data === SEL_REG_CHANNELS) return ABI.encodeFunctionResult('channels()', [CANONICAL])
      const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ target: string; callData: string }>]
      return MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ target, callData }) => {
        if (callData === SEL_TIME) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [BigInt(deadline - 60)])]
        if (callData === SEL_CHANNELS_ADDR) return [true, ABI.encodeFunctionResult('channelsAddress', [SELLER_CONTRACT])]
        const status = target.toLowerCase() === SELLER_CONTRACT ? 2 : 0
        return [true, ABI.encodeFunctionResult('channels(bytes32)', [BUYER, SELLER, status === 2 ? 10_000_000n : 0n, 0n, HASH, BigInt(deadline), 0n, 0n, status])]
      })])
    },
  } as unknown as AbstractProvider

  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: DEPOSITS } as AntsChainConfig
  const reader = new ChannelStateReader((ch, ids, sellers, onRead) => readChannelStates(ch, ids, sellers, provider, onRead), () => (deadline - 60) * 1_000)
  const body = { channels: [{ channelId, seller: SELLER, status: 'active', cumulativeSigned: '8000000', deadline }] }

  const res = await reader.read(body, async () => chain)
  assert.equal(res.landing, true)
  assert.equal(keyPendingSpend(body, res.states), 8_000_000n)
})

test('ChannelStateReader does not replace an open canonical channel state with a seller-contract answer on temporary canonical lag', async () => {
  const channelId = cid(6)
  let next: ChannelChainState = { status: 1, deposit: 25_000_000n, settled: 0n, closeRequestedAt: 0n, contract: CANONICAL }
  const reader = new ChannelStateReader(async (_chain, ids) => new Map(ids.map((id) => [id, next])), () => 1_700_000_000_000)
  const body = { channels: [{ channelId, seller: SELLER, status: 'active', deadline: 1_700_000_500 }] }
  const chain = async (): Promise<AntsChainConfig> => ({}) as AntsChainConfig

  const first = await reader.read(body, chain)
  assert.equal(first.states.get(channelId)?.status, 1)

  next = { status: 2, deposit: 0n, settled: 0n, closeRequestedAt: 0n, contract: null }
  reader.expire()
  const second = await reader.read(body, chain)
  assert.equal(second.confirmed, false)
  assert.equal(second.states.get(channelId)?.status, 1)
  assert.equal(second.states.get(channelId)?.contract, CANONICAL)
})

test('slow seller-contract lookups in early parts do not block canonical reads of later parts', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const slowSellers = new Set([0, 80, 160, 240].map((i) => `0x${(0x60 + i).toString(16).padStart(40, '0')}`))
  const targetId = cid(350)
  const releaseLookups: Array<() => void> = []

  const provider = {
    getCode: async () => '0x01',
    call: async ({ data }: { data: string }) => {
      if (data === SEL_REGISTRY) return ABI.encodeFunctionResult('registry', [REGISTRY])
      if (data === SEL_REG_CHANNELS) return ABI.encodeFunctionResult('channels()', [CANONICAL])
      const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ target: string; callData: string }>]
      if (calls.some((c) => c.callData === SEL_CHANNELS_ADDR && slowSellers.has(c.target.toLowerCase()))) {
        await new Promise<void>((resolve) => releaseLookups.push(resolve))
      }
      return MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map(({ callData }) => {
        if (callData === SEL_TIME) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_100n])]
        if (callData === SEL_CHANNELS_ADDR) return [true, ABI.encodeFunctionResult('channelsAddress', [ZeroAddress])]
        const [chId] = ABI.decodeFunctionData('channels(bytes32)', callData) as unknown as [string]
        const open = chId.toLowerCase() === targetId
        return [true, ABI.encodeFunctionResult('channels(bytes32)', [BUYER, SELLER, open ? 50_000_000n : 0n, 0n, HASH, 0n, 0n, 0n, open ? 1 : 0])]
      })])
    },
  } as unknown as AbstractProvider

  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: DEPOSITS } as AntsChainConfig
  const reader = new ChannelStateReader((ch, ids, sellers, onRead) => readChannelStates(ch, ids, sellers, provider, onRead), () => 1_700_000_100_000)
  const rows = Array.from({ length: 400 }, (_, i) => ({
    channelId: cid(i),
    seller: [0, 80, 160, 240].includes(i) ? `0x${(0x60 + i).toString(16).padStart(40, '0')}` : SELLER,
    status: [0, 80, 160, 240].includes(i) ? 'active' : 'ghost',
    deadline: 1_700_000_500,
  }))

  try {
    const pending = reader.read({ channels: rows }, async () => chain)
    await new Promise((resolve) => setImmediate(resolve))
    context.mock.timers.tick(3_000)
    const res = await pending
    assert.equal(res.states.get(targetId)?.status, 1)
  } finally {
    while (releaseLookups.length > 0) releaseLookups.shift()!()
  }
})

test('direct readChannelStates calls keep Multicall3 aggregate3 batches bounded for large channel lists', async () => {
  let maxAggregateCalls = 0
  const provider = {
    getCode: async () => '0x01',
    call: async ({ data }: { data: string }) => {
      if (data === SEL_REGISTRY) return ABI.encodeFunctionResult('registry', [REGISTRY])
      if (data === SEL_REG_CHANNELS) return ABI.encodeFunctionResult('channels()', [CANONICAL])
      const [calls] = MULTICALL.decodeFunctionData('aggregate3', data) as unknown as [Array<{ callData: string }>]
      maxAggregateCalls = Math.max(maxAggregateCalls, calls.length)
      return MULTICALL.encodeFunctionResult('aggregate3', [[...calls].map((c) => (c.callData === SEL_TIME
        ? [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_100n])]
        : [true, ABI.encodeFunctionResult('channels(bytes32)', [BUYER, SELLER, 1_000_000n, 0n, HASH, 0n, 0n, 0n, 1])]))])
    },
  } as unknown as AbstractProvider

  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: DEPOSITS } as AntsChainConfig
  const ids = Array.from({ length: 2_000 }, (_, i) => cid(i))
  await readChannelStates(chain, ids, new Map(), provider)
  assert.ok(maxAggregateCalls <= 161, `expected <= 161 subcalls per aggregate3 batch, got ${maxAggregateCalls}`)
})

test('channels request-close rejects an empty --identity value instead of falling back to default', async (context) => {
  const harness = await buyerCommandHarness(context)
  const id = cid(99)
  const requestClose = context.mock.method(ChannelsClient.prototype, 'requestClose', async () => 'close-tx')
  context.mock.method(process.stderr, 'write', () => true)
  context.mock.method(process, 'exit', (code?: string | number | null) => { throw new Error(`process.exit(${code})`) })

  await assert.rejects(
    harness.run(registerBuyerChannelsCommand, ['channels', 'request-close', id, '--identity', ''], { [id]: onChain(harness.buyer, 1) }),
    /process\.exit\(1\)/,
  )
  assert.equal(requestClose.mock.callCount(), 0)
})

test('channelsContract surfaces registry-unset and RPC errors instead of falling through to channelsContract()', async () => {
  const chain = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: DEPOSITS } as AntsChainConfig
  const revertError = Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION', data: '0x990a094b' })

  const unsetRegistryProvider = {
    call: async ({ data }: { data: string }) => {
      if (data === SEL_REGISTRY) return ABI.encodeFunctionResult('registry', [ZeroAddress])
      throw revertError
    },
  } as unknown as AbstractProvider
  await assert.rejects(channelsContract(chain, unsetRegistryProvider), /registry is not set/)

  const timeoutProvider = {
    call: async ({ data }: { data: string }) => {
      if (data === SEL_REGISTRY) throw new Error('upstream timeout')
      throw revertError
    },
  } as unknown as AbstractProvider
  await assert.rejects(channelsContract(chain, timeoutProvider), /upstream timeout/)
})
