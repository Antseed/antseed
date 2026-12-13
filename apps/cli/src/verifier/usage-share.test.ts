import assert from 'node:assert/strict'
import test from 'node:test'
import { AbiCoder, getAddress } from 'ethers'
import { encodeMetadata, getServiceMetadataId } from '@antseed/node/payments'
import { channelPredecessors, decodeSettledServices, modelUsageShare, readSettledVolume, serviceRevenueBySeller, settledVolume, type ChannelSettledLog } from './usage-share.js'

const SELLER_A = '0x' + 'a1'.repeat(20)
const SELLER_B = '0x' + 'b2'.repeat(20)

function service(name: string, amount: bigint) {
  return {
    serviceId: getServiceMetadataId(name),
    cumulativeAmount: amount,
    cumulativeInputTokens: 0n,
    cumulativeCachedInputTokens: 0n,
    cumulativeOutputTokens: 0n,
    cumulativeRequestCount: 1n,
    cumulativeOutputImages: 0n,
  }
}

function v5(services: Array<[string, bigint]>): string {
  return encodeMetadata({
    cumulativeInputTokens: 0n,
    cumulativeOutputTokens: 0n,
    cumulativeRequestCount: 1n,
    services: services.map(([name, amount]) => service(name, amount)),
  })
}

function v4(services: Array<[string, bigint]>): string {
  return AbiCoder.defaultAbiCoder().encode(
    ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256',
      'tuple(bytes32 serviceId,uint256 cumulativeAmount,uint256 cumulativeInputTokens,uint256 cumulativeCachedInputTokens,uint256 cumulativeOutputTokens,uint256 cumulativeRequestCount,uint256 cumulativeOutputImages,uint256 cumulativeVideoGenerations,uint256 cumulativeVideoSeconds)[]'],
    [4n, 0n, 0n, 1n, 0n, 0n, 0n, services.map(([name, amount]) => ({ ...service(name, amount), cumulativeVideoGenerations: 0n, cumulativeVideoSeconds: 0n }))],
  )
}

function v3(services: Array<[string, bigint]>): string {
  return AbiCoder.defaultAbiCoder().encode(
    ['uint256', 'uint256', 'uint256', 'uint256', 'uint256',
      'tuple(bytes32 serviceId,uint256 cumulativeAmount,uint256 cumulativeInputTokens,uint256 cumulativeCachedInputTokens,uint256 cumulativeOutputTokens,uint256 cumulativeRequestCount,uint256 cumulativeOutputImages)[]'],
    [3n, 0n, 0n, 1n, 0n, services.map(([name, amount]) => service(name, amount))],
  )
}

function log(channel: string, seller: string, metadata: string, blockNumber: number, logIndex = 0): ChannelSettledLog {
  return { channelId: '0x' + channel.repeat(32), seller, metadata, blockNumber, logIndex }
}

test('decodes v3, v4 and v5 settlement metadata, and nothing else', () => {
  const id = getServiceMetadataId('Example-Model').toLowerCase()
  for (const metadata of [v3([['Example-Model', 7n]]), v4([['Example-Model', 7n]]), v5([['Example-Model', 7n]])]) {
    assert.deepEqual(decodeSettledServices(metadata), [{ serviceId: id, cumulativeAmount: 7n }])
  }
  assert.equal(decodeSettledServices('0x'), null)
  assert.equal(decodeSettledServices(AbiCoder.defaultAbiCoder().encode(['uint256'], [9n])), null)
  assert.equal(decodeSettledServices('0x1234'), null)
})

test('counts only what grew since the channel\'s previous settlement', () => {
  const window = { fromBlock: 100, toBlock: 200 }
  const revenue = serviceRevenueBySeller([
    // Before the window: sets the starting point, earns nothing.
    log('01', SELLER_A, v5([['model-a', 1_000n]]), 50),
    log('01', SELLER_A, v5([['model-a', 1_500n], ['model-b', 200n]]), 120),
    log('01', SELLER_A, v5([['model-a', 1_800n], ['model-b', 200n]]), 150),
    // Another channel of the same seller, first settled in the window: counts in full.
    log('02', SELLER_A, v4([['model-b', 900n]]), 130),
    // After the window: ignored.
    log('01', SELLER_A, v5([['model-a', 9_000n]]), 250),
    log('03', SELLER_B, v3([['model-c', 40n]]), 160),
  ], window)
  const a = revenue.get(getAddress(SELLER_A))!
  assert.equal(a.get(getServiceMetadataId('model-a').toLowerCase()), 800n)
  assert.equal(a.get(getServiceMetadataId('model-b').toLowerCase()), 1_100n)
  assert.equal(revenue.get(getAddress(SELLER_B))!.get(getServiceMetadataId('model-c').toLowerCase()), 40n)
})

test('orders logs by block and log index before subtracting', () => {
  const revenue = serviceRevenueBySeller([
    log('01', SELLER_A, v5([['model-a', 300n]]), 120, 2),
    log('01', SELLER_A, v5([['model-a', 100n]]), 120, 1),
  ], { fromBlock: 100, toBlock: 200 })
  assert.equal(revenue.get(getAddress(SELLER_A))!.get(getServiceMetadataId('model-a').toLowerCase()), 300n)
})

test('one sweep before the window sets each window channel\'s starting point', () => {
  const window = { fromBlock: 1_000_000, toBlock: 1_000_100 }
  const inWindow = [log('01', SELLER_A, v5([['model-a', 1_500n]]), 1_000_050)]
  const lookback = [
    log('01', SELLER_A, v5([['model-a', 400n]]), 900_010),
    // A later settlement that left model-a out: its last amount still stands.
    log('01', SELLER_A, v5([['model-b', 50n]]), 900_020),
    log('01', SELLER_A, v5([['model-a', 1_000n]]), 950_000),
    // Another channel that does not settle in the window is not a predecessor of anything.
    log('02', SELLER_B, v5([['model-a', 9_000n]]), 950_001),
  ]
  const predecessors = channelPredecessors(lookback, inWindow, window.fromBlock)
  assert.deepEqual([...predecessors.keys()], ['0x' + '01'.repeat(32)])
  const revenue = serviceRevenueBySeller(inWindow, window, predecessors)
  assert.equal(revenue.get(getAddress(SELLER_A))!.get(getServiceMetadataId('model-a').toLowerCase()), 500n)
  // A channel idle for longer than the sweep counts its whole cumulative amount (an over-count, never an under-count).
  assert.equal(serviceRevenueBySeller(inWindow, window).get(getAddress(SELLER_A))!.get(getServiceMetadataId('model-a').toLowerCase()), 1_500n)
})

test('the settled volume is read in two bounded scans, however many channels settled', async () => {
  const window = { fromBlock: 2_000, toBlock: 2_999 }
  const channels = Array.from({ length: 300 }, (_, index) => index.toString(16).padStart(2, '0').slice(-2) + index.toString(16).padStart(4, '0'))
  const inWindow = channels.map((channel, index) => ({ ...log('00', SELLER_A, v5([['model-a', 300n]]), 2_000 + index), channelId: `0x${channel.padEnd(64, '0')}` }))
  const before = channels.map((channel, index) => ({ ...log('00', SELLER_A, v5([['model-a', 100n]]), 1_500 + index), channelId: `0x${channel.padEnd(64, '0')}` }))
  const scans: Array<[number, number]> = []
  const read = (deploy: number, lookbackFrom: number, window: { fromBlock: number; toBlock: number }, settled: typeof inWindow) => readSettledVolume({
    provider: {} as never, channelsAddress: '0x' + '0c'.repeat(20), channelsDeployBlock: deploy, blocks: window, lookbackFromBlock: lookbackFrom,
    scan: async (from, to) => {
      scans.push([from, to])
      return [...settled, ...before].filter((entry) => entry.blockNumber >= from && entry.blockNumber <= to)
    },
  })
  const volume = await read(1_000, 1_200, window, inWindow)
  // The window, then one sweep from the lookback start to the block before it: never one read per channel.
  assert.deepEqual(scans, [[2_000, 2_999], [1_200, 1_999]])
  assert.equal(volume.total, 300n * 200n)
  // The sweep never starts before the channels contract was deployed.
  scans.length = 0
  await read(1_700, 0, window, inWindow)
  assert.deepEqual(scans, [[2_000, 2_999], [1_700, 1_999]])
  // An epoch without settlements needs no sweep.
  scans.length = 0
  assert.equal((await read(0, 0, { fromBlock: 5_000, toBlock: 5_999 }, [])).total, 0n)
  assert.deepEqual(scans, [[5_000, 5_999]])
})

test('a model is top-used only above 10% of the volume, exactly', () => {
  const volume = (modelAmount: bigint, other: bigint) => settledVolume(new Map([
    [getAddress(SELLER_A), new Map([[getServiceMetadataId('Model-A').toLowerCase(), modelAmount]])],
    [getAddress(SELLER_B), new Map([[getServiceMetadataId('other').toLowerCase(), other]])],
  ]))
  assert.equal(modelUsageShare(volume(100n, 900n), 'model-a', ['Model-A']).topUsed, false)
  assert.equal(modelUsageShare(volume(101n, 900n), 'model-a', ['Model-A']).topUsed, true)
  // Metadata ids are case-sensitive: a spelling the seller did not advertise counts nothing.
  assert.equal(modelUsageShare(volume(500n, 500n), 'model-a', ['model-a']).modelVolume, 0n)
  assert.equal(modelUsageShare(volume(0n, 0n), 'model-a', ['Model-A']).topUsed, false)
})
