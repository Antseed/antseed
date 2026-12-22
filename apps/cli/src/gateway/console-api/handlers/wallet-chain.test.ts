import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AbiCoder, Interface, ZeroAddress, type AbstractProvider } from 'ethers'
import type { AntsChainConfig } from '@antseed/ants'
import { readChannelStates } from './wallet-chain.js'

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

test('channels are read on the contract the deposits contract accepts, whatever is configured, and a seller\'s own is no exit', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const next = `0x${'c5'.repeat(20)}`
  // The configured contract still has the first channel, but the registry has moved on from it.
  const records = { [CANONICAL]: { [id(1)]: { deposit: 9n, status: 1 } }, [next]: { [id(1)]: { deposit: 5n, status: 1 } }, [UNDERLYING]: { [id(2)]: { deposit: 7n, status: 1 } } }
  const read = async (current: string) => [...await readChannelStates({ ...CHAIN, depositsContractAddress: `0x${'d2'.repeat(20)}` }, [id(1), id(2)], new Map([[id(2), FACADE]]), fakeProvider(records, { current }))]
    .map(([channelId, state]) => [channelId, state.deposit, state.contract && state.contract.toLowerCase()])
  await assert.rejects(read(ZeroAddress), /names no channels contract/)
  assert.deepEqual(await read(next), [[id(1), 5n, next], [id(2), 7n, null]])
  // What was found is asked again after ten minutes, a failed lookup at once.
  context.mock.timers.tick(10 * 60_000 - 1)
  assert.equal((await read(CANONICAL))[0]![2], next)
  context.mock.timers.tick(1)
  await assert.rejects(read(ZeroAddress))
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
