import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AbiCoder, Interface, type AbstractProvider } from 'ethers'
import type { AntsChainConfig } from '@antseed/ants'
import { readChannelStates } from './wallet-chain.js'

const CANONICAL = `0x${'c1'.repeat(20)}`
const UNDERLYING = `0x${'c2'.repeat(20)}`
const FACADE = `0x${'f1'.repeat(20)}`
/** Another, whose own contract cannot be read. */
const BROKEN_FACADE = `0x${'f2'.repeat(20)}`
const BROKEN = `0x${'c3'.repeat(20)}`
const PLAIN_SELLER = `0x${'51'.repeat(20)}`
const CHAIN = { chainId: 'base-mainnet', evmChainId: 8453, rpcUrl: 'http://127.0.0.1:1', channelsContractAddress: CANONICAL } as AntsChainConfig
const CHANNELS = new Interface(['function channels(bytes32) view returns (address buyer, address seller, uint128 deposit, uint128 settled, bytes32 metadataHash, uint256 deadline, uint256 settledAt, uint256 closeRequestedAt, uint8 status)'])
const MULTICALL = new Interface([
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[])',
  'function getCurrentBlockTimestamp() view returns (uint256)',
])
const PROBE = new Interface(['function channelsAddress() view returns (address)'])
const id = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`

/** A chain without Multicall3, so every read is a plain eth_call this fake answers. */
function fakeProvider(records: Record<string, Record<string, { deposit: bigint; status: number }>>, opts: { probeFails?: boolean; underlyingReverts?: boolean; names?: string } = {}): AbstractProvider {
  return {
    getCode: async () => '0x',
    call: async ({ to, data }: { to: string; data: string }) => {
      const target = to.toLowerCase()
      if (data.startsWith(PROBE.getFunction('channelsAddress')!.selector)) {
        if (opts.probeFails) throw new Error('rpc timeout')
        const named = target === FACADE ? opts.names ?? UNDERLYING : target === BROKEN_FACADE ? BROKEN : null
        return named ? AbiCoder.defaultAbiCoder().encode(['address'], [named]) : '0x'
      }
      if (data === MULTICALL.encodeFunctionData('getCurrentBlockTimestamp')) return '0x'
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

test('a facade configured as the channels contract is read through, and asked again after a failed lookup and after ten minutes', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const moved = `0x${'c4'.repeat(20)}`
  const chain = { ...CHAIN, channelsContractAddress: FACADE }
  const record = { [id(2)]: { deposit: 7n, status: 1 } }
  const read = async (records: Parameters<typeof fakeProvider>[0], opts = {}) => (
    (await readChannelStates(chain, [id(2)], new Map(), fakeProvider(records, opts))).get(id(2)))
  // Not looked up, the facade itself is read, and it holds no channels.
  assert.equal((await read({ [UNDERLYING]: record }, { probeFails: true }))?.status, 0)
  // Each state says which contract it is on, for the exits.
  const found = await read({ [UNDERLYING]: record })
  assert.deepEqual([found?.status, found?.contract?.toLowerCase()], [1, UNDERLYING])
  // The facade's registry moves to a new contract.
  context.mock.timers.tick(10 * 60_000 - 1)
  assert.equal((await read({ [moved]: record }, { names: moved }))?.status, 0)
  context.mock.timers.tick(1)
  assert.equal((await read({ [moved]: record }, { names: moved }))?.contract?.toLowerCase(), moved)
})

test('a channel the configured contract has no record of is read on the one the registry names; a seller\'s own is no exit', async () => {
  const registry = `0x${'e1'.repeat(20)}`
  const next = `0x${'c5'.repeat(20)}`
  const base = fakeProvider({ [next]: { [id(1)]: { deposit: 5n, status: 1 } }, [UNDERLYING]: { [id(2)]: { deposit: 7n, status: 1 } } })
  let down = true
  const provider = { ...base, call: async (tx: { to: string; data: string }) => {
    if (tx.to.toLowerCase() !== registry) return base.call(tx)
    if (down) throw new Error('rpc timeout')
    return AbiCoder.defaultAbiCoder().encode(['address'], [next])
  } } as unknown as AbstractProvider
  const read = async () => [...await readChannelStates({ ...CHAIN, registryContractAddress: registry }, [id(1), id(2)], new Map([[id(2), FACADE]]), provider)]
    .map(([channelId, state]) => [channelId, state.status, state.contract?.toLowerCase()])
  // Registry unread: nothing is said about either.
  assert.deepEqual(await read(), [])
  down = false
  assert.deepEqual(await read(), [[id(1), 1, next], [id(2), 1, undefined]])
})

test('readChannelStates reads eighty channels and the time of their block in one call', async () => {
  let calls = 0
  const provider = {
    getCode: async () => '0x01',
    call: async ({ data }: { data: string }) => {
      if (data.startsWith(PROBE.getFunction('channelsAddress')!.selector)) return '0x'
      calls++
      const results = [...MULTICALL.decodeFunctionData('aggregate3', data)[0]].map((call) => [true, call.callData === MULTICALL.encodeFunctionData('getCurrentBlockTimestamp')
        ? MULTICALL.encodeFunctionResult('getCurrentBlockTimestamp', [1_700_000_000n])
        : CHANNELS.encodeFunctionResult('channels', [CANONICAL, CANONICAL, 1n, 0n, id(0), 0n, 0n, 0n, 1])])
      return MULTICALL.encodeFunctionResult('aggregate3', [results])
    },
  } as unknown as AbstractProvider
  const ids = Array.from({ length: 80 }, (_, index) => id(index + 1))
  const states = await readChannelStates({ ...CHAIN, channelsContractAddress: BROKEN }, ids, new Map(), provider)
  assert.deepEqual([calls, states.size, states.get(id(80))?.blockTime], [1, 80, 1_700_000_000])
})
