import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { AbiCoder, Interface, ZeroAddress, type AbstractProvider } from 'ethers'
import type { AntsChainConfig } from '@antseed/ants'
import { resetSharedChainProviders } from '../../../proxy/chain-rpc.js'
import { ChannelStateReader } from '../../channel-states.js'
import { pendingSpend } from '../../key-wallet.js'
import { balanceBeside, markFinal, readChannelStates } from '../../channel-chain-reader.js'
import { createRewardsReader } from './wallet-chain.js'

const CANONICAL = `0x${'c1'.repeat(20)}`
const UNDERLYING = `0x${'c2'.repeat(20)}`
const FACADE = `0x${'f1'.repeat(20)}`
/** Another, whose own contract cannot be read. */
const BROKEN_FACADE = `0x${'f2'.repeat(20)}`
const BROKEN = `0x${'c3'.repeat(20)}`
const PLAIN_SELLER = `0x${'51'.repeat(20)}`
const CHAIN = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: 'http://127.0.0.1:1', channelsContractAddress: CANONICAL, depositsContractAddress: `0x${'d1'.repeat(20)}` } as AntsChainConfig
const CHANNELS = new Interface(['function channels(bytes32) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)'])
const MULTICALL = new Interface([
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[])',
])
const TIME = new Interface(['function getCurrentBlockTimestamp() view returns (uint256)'])
const PROBE = new Interface(['function channelsAddress() view returns (address)', 'function registry() view returns (address)', 'function channels() view returns (address)'])
const id = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`

/** A chain without Multicall3, so every read is a plain eth_call this fake answers. */
function fakeProvider(records: Record<string, Record<string, { deposit: bigint; status: number }>>, opts: { probeFails?: boolean; underlyingReverts?: boolean; current?: string } = {}): AbstractProvider {
  return {
    getCode: async () => '0x',
    getBlock: async () => ({ timestamp: 1_000 }),
    call: async ({ to, data }: { to: string; data: string }) => {
      const target = to.toLowerCase()
      if (data === TIME.encodeFunctionData('getCurrentBlockTimestamp')) return '0x'
      if (data.startsWith(PROBE.getFunction('channelsAddress')!.selector)) {
        if (opts.probeFails) throw new Error('rpc timeout')
        const named = target === FACADE ? UNDERLYING : target === BROKEN_FACADE ? BROKEN : null
        return named ? AbiCoder.defaultAbiCoder().encode(['address'], [named]) : '0x'
      }
      if (data === PROBE.encodeFunctionData('registry')) return PROBE.encodeFunctionResult('registry', [PLAIN_SELLER])
      if (data === PROBE.encodeFunctionData('channels')) return PROBE.encodeFunctionResult('channels', [opts.current ?? CANONICAL])
      if (opts.underlyingReverts && target === UNDERLYING) throw Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION', data: '0x' })
      if (target === BROKEN) throw new Error('rpc timeout')
      const [channelId] = CHANNELS.decodeFunctionData('channels', data)
      const record = records[target]?.[channelId as string] ?? { deposit: 0n, status: 0 }
      return CHANNELS.encodeFunctionResult('channels', [CANONICAL, FACADE, record.deposit, 0n, `0x${'00'.repeat(32)}`, 0n, 0n, 0n, record.status])
    },
  } as unknown as AbstractProvider
}

test('readChannelStates reads a channel missing on the canonical contract behind its seller facade', async () => {
  const provider = fakeProvider({ [CANONICAL]: { [id(1)]: { deposit: 5n, status: 1 } }, [UNDERLYING]: { [id(2)]: { deposit: 7n, status: 1 } } })
  const sellers = new Map([[id(2), FACADE], [id(3), PLAIN_SELLER]])
  const early: string[][] = []
  const states = await readChannelStates(CHAIN, [id(1), id(2), id(3)], sellers, provider, (found) => { early.push([...found.keys()]) })
  // What the configured contract has is passed on before the facade is looked up.
  assert.deepEqual(early, [[id(1)]])
  assert.equal(states.get(id(1))?.status, 1)
  // Active on the facade's channels contract, so not missing.
  assert.deepEqual([states.get(id(2))?.status, states.get(id(2))?.deposit], [1, 7n])
  // A plain seller has no other contract: the record really is missing.
  assert.equal(states.get(id(3))?.status, 0)
})

test('readChannelStates leaves out a missing channel whose facade could not be checked', async () => {
  const states = await readChannelStates(CHAIN, [id(2)], new Map([[id(2), FACADE]]), fakeProvider({}, { probeFails: true }))
  assert.equal(states.has(id(2)), false)
})

test('readChannelStates leaves out a facade channel its own contract could not read', async () => {
  const states = await readChannelStates(CHAIN, [id(2)], new Map([[id(2), FACADE]]), fakeProvider({}, { underlyingReverts: true }))
  assert.equal(states.has(id(2)), false)
})

test('readChannelStates keeps what other sellers\' own contracts answered when one cannot be read', async () => {
  const provider = fakeProvider({ [UNDERLYING]: { [id(2)]: { deposit: 7n, status: 2 } } })
  for (const sellers of [[[id(1), BROKEN_FACADE], [id(2), FACADE]], [[id(2), FACADE], [id(1), BROKEN_FACADE]]] as Array<Array<[string, string]>>) {
    const states = await readChannelStates(CHAIN, sellers.map(([channelId]) => channelId), new Map(sellers), provider)
    assert.deepEqual([...states].map(([channelId, state]) => [channelId, state.status]), [[id(2), 2]])
  }
})

test('channels are read on the contract the deposits contract accepts, whatever is configured, and a seller\'s own is no exit', async () => {
  const next = `0x${'c5'.repeat(20)}`
  // The configured contract still has the first channel, but the registry has moved on from it.
  const records = { [CANONICAL]: { [id(1)]: { deposit: 9n, status: 1 } }, [next]: { [id(1)]: { deposit: 5n, status: 1 } }, [UNDERLYING]: { [id(2)]: { deposit: 7n, status: 1 } } }
  const read = async (current: string) => [...await readChannelStates({ ...CHAIN, depositsContractAddress: `0x${'d2'.repeat(20)}` }, [id(1), id(2)], new Map([[id(2), FACADE]]), fakeProvider(records, { current }))]
    .map(([channelId, state]) => [channelId, state.deposit, state.contract && state.contract.toLowerCase()])
  await assert.rejects(read(ZeroAddress), /names no channels contract/)
  assert.deepEqual(await read(next), [[id(1), 5n, next], [id(2), 7n, null]])
  assert.equal((await read(CANONICAL))[0]![2], CANONICAL)
})

test('readChannelStates reads eighty channels in one call, and leaves out one that did not answer', async () => {
  let calls = 0
  const provider = {
    getCode: async () => '0x01',
    call: async ({ data }: { data: string }) => {
      if (!data.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) return AbiCoder.defaultAbiCoder().encode(['address'], [CANONICAL])
      calls++
      const results = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]].map((_, index) => [index > 1, index > 1 ? CHANNELS.encodeFunctionResult('channels', [CANONICAL, CANONICAL, 1n, 0n, id(0), 0n, 0n, 0n, 1]) : '0x'])
      return MULTICALL.encodeFunctionResult('aggregate3', [results])
    },
  } as unknown as AbstractProvider
  const ids = Array.from({ length: 80 }, (_, index) => id(index + 1))
  const states = await readChannelStates(CHAIN, ids, new Map(), provider)
  assert.deepEqual([calls, states.size, states.has(id(1))], [1, 79, false])
})

test('readChannelStates never gives a channel the time of a later block than its own, however the batch is split', async () => {
  for (const limit of [3, 4, 5, 7, 161]) for (const count of [1, 2, 3, 5, 6, 10, 80]) {
    let time = 1_000_000
    const provider = {
      getCode: async () => '0x01',
      call: async ({ data }: { data: string }) => {
        if (!data.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) return AbiCoder.defaultAbiCoder().encode(['address'], [CANONICAL])
        const calls = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]] as Array<{ callData: string }>
        if (calls.length > limit) throw new Error('request too large')
        // Every answer comes from an older block than the one before, as from endpoints that lag; a channel's deposit says which.
        const block = BigInt(time -= 2)
        return MULTICALL.encodeFunctionResult('aggregate3', [calls.map(({ callData }) => [true, callData === TIME.encodeFunctionData('getCurrentBlockTimestamp')
          ? TIME.encodeFunctionResult('getCurrentBlockTimestamp', [block])
          : CHANNELS.encodeFunctionResult('channels', [CANONICAL, CANONICAL, block, 0n, id(0), 0n, 0n, 0n, 1])])])
      },
    } as unknown as AbstractProvider
    const states = [...(await readChannelStates(CHAIN, Array.from({ length: count }, (_, index) => id(index + 1)), new Map(), provider)).values()]
    assert.equal(states.length, count)
    assert.ok(states.every(({ blockTime, deposit }) => blockTime! > 0 && blockTime! <= Number(deposit)), `${count} channels, ${limit} calls a batch`)
    if (limit === 161) assert.ok(states.every(({ blockTime, deposit }) => blockTime === Number(deposit)))
  }
})

test('a fresh read uses the contract the registry names now, though an older lookup was still on its way', async () => {
  const next = `0x${'c5'.repeat(20)}`
  const opts = { current: CANONICAL }
  const answer = fakeProvider({ [CANONICAL]: { [id(1)]: { deposit: 9n, status: 1 } }, [next]: { [id(1)]: { deposit: 5n, status: 1 } } }, opts)
  let release = (): void => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let lookups = 0
  const provider = {
    getCode: answer.getCode,
    getBlock: answer.getBlock,
    call: async (call: { to: string; data: string }) => {
      const result = await answer.call(call)
      if (call.data === PROBE.encodeFunctionData('channels') && lookups++ === 0) await held
      return result
    },
  } as unknown as AbstractProvider
  const reader = new ChannelStateReader((chain, ids, sellers) => readChannelStates(chain, ids, sellers, provider))
  const read = () => reader.read({ channels: [{ channelId: id(1), status: 'active' }] }, async () => ({ ...CHAIN, depositsContractAddress: `0x${'d3'.repeat(20)}` }))
  const cold = read()
  while (lookups === 0) await new Promise((resolve) => setImmediate(resolve))
  opts.current = next
  reader.expire()
  const fresh = read()
  release()
  await cold
  await fresh
  assert.equal((await read()).states.get(id(1))?.deposit, 5n)
})

test('a channel says what its wallet had in the deposits only when one call read both', async () => {
  const balanceOf = new Interface(['function getBuyerBalance(address) view returns (uint256, uint256, uint256)'])
  const read = async (limit: number) => {
    const provider = {
      getCode: async () => '0x01',
      call: async ({ data }: { data: string }) => {
        if (!data.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) return AbiCoder.defaultAbiCoder().encode(['address'], [CANONICAL])
        const calls = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]] as Array<{ callData: string }>
        if (calls.length > limit) throw new Error('request too large')
        return MULTICALL.encodeFunctionResult('aggregate3', [calls.map(({ callData }) => [true, callData.startsWith(balanceOf.getFunction('getBuyerBalance')!.selector)
          ? balanceOf.encodeFunctionResult('getBuyerBalance', [9n, 5n, 7n])
          : callData === TIME.encodeFunctionData('getCurrentBlockTimestamp')
            ? TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_000n])
            : CHANNELS.encodeFunctionResult('channels', [CANONICAL, CANONICAL, 5n, 0n, id(0), 0n, 0n, 0n, 1])])])
      },
    } as unknown as AbstractProvider
    const states = await readChannelStates(CHAIN, [id(1), id(2)], new Map(), provider, undefined, `0x${'b1'.repeat(20)}`)
    assert.deepEqual([...states.values()].map(({ status, deposit }) => [status, deposit]), [[1, 5n], [1, 5n]])
    return balanceBeside(states)
  }
  assert.deepEqual([await read(7), await read(6), balanceBeside(new Map())], ['9 5 7', 'unknown', null])
})

test('an RPC that cannot read a finalized block is not asked again for a while', async (context) => {
  context.mock.timers.enable({ apis: ['Date'] })
  let asked = 0
  const answer = fakeProvider({ [CANONICAL]: { [id(1)]: { deposit: 9n, status: 2 } } })
  const provider = {
    getCode: answer.getCode,
    getBlock: answer.getBlock,
    call: async (call: { to: string; data: string; blockTag?: string }) => {
      if (call.blockTag !== 'finalized') return answer.call(call)
      asked++
      throw new Error('missing trie node')
    },
  } as unknown as AbstractProvider
  const read = async () => markFinal(CHAIN, await readChannelStates(CHAIN, [id(1)], new Map(), provider), provider)
  assert.equal((await read()).get(id(1))?.final, undefined)
  await read()
  assert.equal(asked, 1)
  context.mock.timers.tick(10 * 60_000)
  await read()
  assert.equal(asked, 2)
})

test('a channel on neither contract is known to be missing only as of the earlier read', async () => {
  const read = async (first: number | null, second: number | null) => {
    const provider = {
      getCode: async () => '0x01',
      call: async ({ data }: { data: string }) => {
        if (!data.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) return AbiCoder.defaultAbiCoder().encode(['address'], [CANONICAL])
        const calls = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]] as Array<{ target: string; callData: string }>
        const time = calls.some(({ target }) => target.toLowerCase() === UNDERLYING) ? second : first
        return MULTICALL.encodeFunctionResult('aggregate3', [calls.map(({ callData }) => {
          if (callData === TIME.encodeFunctionData('getCurrentBlockTimestamp')) return time === null ? [false, '0x'] : [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [time])]
          if (callData === PROBE.encodeFunctionData('channelsAddress')) return [true, PROBE.encodeFunctionResult('channelsAddress', [UNDERLYING])]
          return [true, CHANNELS.encodeFunctionResult('channels', [CANONICAL, CANONICAL, 0n, 0n, id(0), 0n, 0n, 0n, 0])]
        })])
      },
    } as unknown as AbstractProvider
    const state = (await readChannelStates(CHAIN, [id(1)], new Map([[id(1), FACADE]]), provider)).get(id(1))
    return [state?.status, state?.blockTime]
  }
  assert.deepEqual([await read(998, 1002), await read(1002, 998), await read(null, 1002), await read(1002, null)], [[0, 998], [0, 998], [0, undefined], [0, undefined]])
})

test('an ended channel is final only once a finalized block has it ended', async () => {
  // 1 ended long ago, 2 just now, 3 is open.
  const latest: Record<string, number> = { [id(1)]: 3, [id(2)]: 2, [id(3)]: 1 }
  const finalized: Record<string, number> = { [id(1)]: 3, [id(2)]: 1, [id(3)]: 1 }
  const asked: string[] = []
  let pruned = false
  const provider = {
    getCode: async () => '0x01',
    call: async ({ data, blockTag }: { data: string; blockTag?: string }) => {
      if (!data.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) return AbiCoder.defaultAbiCoder().encode(['address'], [CANONICAL])
      if (blockTag === 'finalized' && pruned) throw new Error('missing trie node')
      return MULTICALL.encodeFunctionResult('aggregate3', [[...MULTICALL.decodeFunctionData('aggregate3', data)[0]].map(({ callData }: { callData: string }) => {
        if (callData === TIME.encodeFunctionData('getCurrentBlockTimestamp')) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1])]
        const [channelId] = CHANNELS.decodeFunctionData('channels', callData) as unknown as [string]
        if (blockTag === 'finalized') asked.push(channelId)
        return [true, CHANNELS.encodeFunctionResult('channels', [CANONICAL, CANONICAL, 1n, 0n, id(0), 0n, 0n, 0n, (blockTag === 'finalized' ? finalized : latest)[channelId]!])]
      })])
    },
  } as unknown as AbstractProvider
  const read = async () => [...(await markFinal(CHAIN, await readChannelStates(CHAIN, [id(1), id(2), id(3)], new Map(), provider), provider)).values()].map(({ status, final }) => [status, final])
  assert.deepEqual(await read(), [[3, true], [2, undefined], [1, undefined]])
  assert.deepEqual(asked, [id(1), id(2)])
  // An RPC that cannot say keeps the states, none of them final.
  pruned = true
  assert.deepEqual(await read(), [[3, undefined], [2, undefined], [1, undefined]])
})

test('retired rows skip seller contract lookups and channels opened after the finalized block are not marked final early', async () => {
  const ghostId = id(10)
  const settledId = id(11)
  const recentOpenId = id(12)
  const recentClosedId = id(13)
  const latest: Record<string, number> = { [ghostId]: 0, [settledId]: 0, [recentOpenId]: 1, [recentClosedId]: 2 }
  const finalized: Record<string, number> = { [ghostId]: 0, [settledId]: 0, [recentOpenId]: 0, [recentClosedId]: 0 }
  const probedSellers: string[] = []
  const latestReads: string[] = []
  let clock = 1_700_000_000_000

  const provider = {
    getCode: async () => '0x01',
    call: async ({ data, blockTag }: { data: string; blockTag?: string }) => {
      if (!data.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) return AbiCoder.defaultAbiCoder().encode(['address'], [CANONICAL])
      const calls = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]] as Array<{ target: string; callData: string }>
      return MULTICALL.encodeFunctionResult('aggregate3', [calls.map(({ target, callData }) => {
        if (callData === TIME.encodeFunctionData('getCurrentBlockTimestamp')) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_000])]
        if (callData === PROBE.encodeFunctionData('channelsAddress')) {
          probedSellers.push(target.toLowerCase())
          return [true, PROBE.encodeFunctionResult('channelsAddress', [UNDERLYING])]
        }
        const [channelId] = CHANNELS.decodeFunctionData('channels', callData) as unknown as [string]
        if (target.toLowerCase() === UNDERLYING) {
          return [true, CHANNELS.encodeFunctionResult('channels', [CANONICAL, FACADE, 5_000_000n, 0n, id(0), 0n, 0n, 0n, 1])]
        }
        if (blockTag !== 'finalized') latestReads.push(channelId)
        const status = (blockTag === 'finalized' ? finalized : latest)[channelId] ?? 0
        return [true, CHANNELS.encodeFunctionResult('channels', [CANONICAL, PLAIN_SELLER, 1_000_000n, 0n, id(0), 0n, 0n, 0n, status])]
      })])
    },
  } as unknown as AbstractProvider

  const reader = new ChannelStateReader(
    async (chain, ids, sellers, onRead) => markFinal(chain, await readChannelStates(chain, ids, sellers, provider, onRead), provider),
    () => clock,
  )
  const rows = {
    channels: [
      { channelId: ghostId, seller: FACADE, status: 'ghost', deadline: 1_699_999_000 },
      { channelId: settledId, seller: FACADE, status: 'settled', deadline: 1_699_999_000 },
      { channelId: recentOpenId, seller: PLAIN_SELLER, status: 'ghost', deadline: 1_699_999_000 },
      { channelId: recentClosedId, seller: PLAIN_SELLER, status: 'ghost', deadline: 1_699_999_000 },
    ],
  }

  const first = await reader.read(rows, async () => CHAIN)
  assert.deepEqual(probedSellers, [])
  assert.equal(first.states.get(ghostId)?.status, 0)
  assert.equal(first.states.get(settledId)?.status, 0)
  assert.deepEqual([first.states.get(recentOpenId)?.status, first.states.get(recentOpenId)?.final], [1, undefined])
  assert.deepEqual([first.states.get(recentClosedId)?.status, first.states.get(recentClosedId)?.final], [2, undefined])

  latestReads.length = 0
  latest[recentClosedId] = 1
  clock += 30_001
  const second = await reader.read(rows, async () => CHAIN)
  assert.deepEqual(probedSellers, [])
  assert.ok(latestReads.includes(recentOpenId))
  assert.ok(latestReads.includes(recentClosedId))
  assert.deepEqual([second.states.get(recentOpenId)?.status, second.states.get(recentOpenId)?.final], [1, undefined])
  assert.deepEqual([second.states.get(recentClosedId)?.status, second.states.get(recentClosedId)?.final], [1, undefined])
})

/** Channel 1, signed for in full, on a chain with a finalized block. `on` is what each contract has of it, then in the finalized block. */
function facadeChain(state: { current: string; behindFacade: string; time: number; on: Record<string, number>; finalized?: Record<string, number>; finalizedTime?: number }) {
  const provider = {
    getCode: async () => '0x01',
    call: async ({ data, blockTag }: { data: string; blockTag?: string }) => {
      if (data === PROBE.encodeFunctionData('registry')) return PROBE.encodeFunctionResult('registry', [PLAIN_SELLER])
      if (data === PROBE.encodeFunctionData('channels')) return PROBE.encodeFunctionResult('channels', [state.current])
      const calls = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]] as Array<{ target: string; callData: string }>
      const then = blockTag === 'finalized'
      return MULTICALL.encodeFunctionResult('aggregate3', [calls.map(({ target, callData }) => {
        if (callData === TIME.encodeFunctionData('getCurrentBlockTimestamp')) return [true, TIME.encodeFunctionResult('getCurrentBlockTimestamp', [then ? state.finalizedTime ?? 0 : state.time])]
        if (callData === PROBE.encodeFunctionData('channelsAddress')) return [true, PROBE.encodeFunctionResult('channelsAddress', [state.behindFacade])]
        const status = (then ? state.finalized ?? {} : state.on)[target.toLowerCase()] ?? 0
        return [true, CHANNELS.encodeFunctionResult('channels', [CANONICAL, FACADE, status ? 5_000_000n : 0n, 0n, id(0), 0n, 0n, 0n, status])]
      })])
    },
  } as unknown as AbstractProvider
  const reader = new ChannelStateReader(async (chain, ids, sellers, onRead) => markFinal(chain, await readChannelStates(chain, ids, sellers, provider, onRead), provider))
  const body = { channels: [{ channelId: id(1), seller: FACADE, status: 'active', cumulativeSigned: '3000000', deadline: 1_000 }] }
  return async () => {
    reader.expire()
    const { states, confirmed } = await reader.read(body, async () => ({ ...CHAIN, depositsContractAddress: `0x${'d4'.repeat(20)}` }))
    const found = states.get(id(1))
    return { status: found?.status, contract: found?.contract && found.contract.toLowerCase(), confirmed, pending: pendingSpend(body, states) }
  }
}

test('what is signed on a seller\'s own contract stops counting once no reserve for it can land in the deposits', async () => {
  const state = { current: CANONICAL, behindFacade: UNDERLYING, time: 1_000, on: { [UNDERLYING]: 2 } }
  const read = facadeChain(state)
  // Its deadline has not passed in the block read: the reserve can still land.
  assert.deepEqual(await read(), { status: 2, contract: null, confirmed: true, pending: 3_000_000n })
  state.time = 1_001
  assert.deepEqual(await read(), { status: 2, contract: null, confirmed: true, pending: 0n })
})

test('a channel is no longer offered on a contract the deposits left, though its seller\'s contract still names that one', async () => {
  const next = `0x${'c5'.repeat(20)}`
  const state = { current: CANONICAL, behindFacade: CANONICAL, time: 900, on: { [CANONICAL]: 1 } }
  const read = facadeChain(state)
  assert.deepEqual(await read(), { status: 1, contract: CANONICAL, confirmed: true, pending: 3_000_000n })
  state.current = next
  assert.deepEqual(await read(), { status: 1, contract: null, confirmed: true, pending: 3_000_000n })
})

test('a dropped reserve is given up for what the seller\'s own contract has once a finalized block has no record of it either', async () => {
  const state = { current: CANONICAL, behindFacade: UNDERLYING, time: 1_100, on: { [CANONICAL]: 1 } as Record<string, number>, finalized: { [CANONICAL]: 1 } as Record<string, number>, finalizedTime: 990 }
  const read = facadeChain(state)
  await read()
  state.on = { [UNDERLYING]: 1 }
  const kept = { status: 1, contract: CANONICAL, confirmed: false, pending: 3_000_000n }
  // The latest read came from a node that lags; then the finalized block does not have it, but is no later than the deadline.
  assert.deepEqual(await read(), kept)
  state.finalized = {}
  assert.deepEqual(await read(), kept)
  state.finalizedTime = 1_050
  assert.deepEqual(await read(), { status: 1, contract: null, confirmed: true, pending: 0n })
  // The seller's own contract can still end it.
  state.on = { [UNDERLYING]: 2 }
  assert.equal((await read()).status, 2)
})

test('a seller\'s contract that uses up the gas of a lookup hides only its own channel', async () => {
  const answer = fakeProvider({ [UNDERLYING]: { [id(2)]: { deposit: 7n, status: 1 } } })
  const provider = {
    getCode: async () => '0x01',
    call: async ({ to, data }: { to: string; data: string }) => {
      if (!data.startsWith(MULTICALL.getFunction('aggregate3')!.selector)) return answer.call({ to, data })
      const calls = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]] as Array<{ target: string; callData: string }>
      if (calls.some(({ target, callData }) => target.toLowerCase() === BROKEN_FACADE && callData === PROBE.encodeFunctionData('channelsAddress'))) throw new Error('out of gas')
      const results = await Promise.all(calls.map(({ target, callData }) => answer.call({ to: target, data: callData })))
      return MULTICALL.encodeFunctionResult('aggregate3', [results.map((result) => [true, result])])
    },
  } as unknown as AbstractProvider
  const states = await readChannelStates(CHAIN, [id(1), id(2), id(3)], new Map([[id(1), BROKEN_FACADE], [id(2), FACADE], [id(3), PLAIN_SELLER]]), provider)
  assert.deepEqual([...states].map(([channelId, { status }]) => [channelId, status]).sort(), [[id(2), 1], [id(3), 0]])
})

test('a wallet\'s rewards do not wait for those on another chain, and share one context with others on their own', { timeout: 10_000 }, async (context) => {
  const asked: number[] = []
  const chains = await Promise.all([1, 2].map(async (evmChainId) => {
    const server = createServer((_req, res) => {
      asked.push(evmChainId)
      // The first chain's RPC never answers; the second's refuses.
      if (evmChainId === 2) res.writeHead(400).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    context.after(() => { server.close(); server.closeAllConnections() })
    return { ...CHAIN, evmChainId, rpcUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, registryContractAddress: PLAIN_SELLER } as AntsChainConfig
  }))
  resetSharedChainProviders()
  context.after(() => resetSharedChainProviders())
  const read = createRewardsReader()
  void read(chains[0]!, PLAIN_SELLER).catch(() => {})
  while (!asked.includes(1)) await new Promise((resolve) => setTimeout(resolve, 5))
  await assert.rejects(read(chains[1]!, PLAIN_SELLER))
  assert.ok(asked.includes(2))
})
