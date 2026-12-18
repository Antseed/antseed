import assert from 'node:assert/strict'
import test from 'node:test'
import { AbiCoder, Interface, getAddress } from 'ethers'
import { encodeMetadata, getServiceMetadataId } from '@antseed/node/payments'
import { CHANNEL_SETTLED_ABI, channelPredecessors, decodeSettledServices, epochBlockRange, epochBlocks, modelUsageShare, readSettledVolume, sellerModelUsageShare, serviceRevenueBySeller, settledTotal, settledTotalBySeller, settledVolume, type ChannelSettledLog } from './usage-share.js'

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

/** A settlement; its `delta` is filled in by `settle` unless given. */
function log(channel: string, seller: string, metadata: string, blockNumber: number, logIndex = 0, delta = -1n): ChannelSettledLog {
  return { channelId: '0x' + channel.repeat(32), seller, metadata, blockNumber, logIndex, delta }
}

/**
 * The logs with the `delta` each moved, as the contract emits it: the growth of the channel's summed cumulative
 * amounts since its previous settlement in `logs` (a `delta` given in `log` is kept).
 */
function settle(logs: ChannelSettledLog[]): ChannelSettledLog[] {
  const last = new Map<string, bigint>()
  const ordered = [...logs].sort((left, right) => left.blockNumber - right.blockNumber || left.logIndex - right.logIndex)
  const deltas = new Map<ChannelSettledLog, bigint>()
  for (const entry of ordered) {
    const sum = (decodeSettledServices(entry.metadata) ?? []).reduce((total, service) => total + service.cumulativeAmount, 0n)
    const before = last.get(entry.channelId) ?? 0n
    deltas.set(entry, entry.delta >= 0n ? entry.delta : sum - before)
    last.set(entry.channelId, sum > before ? sum : before)
  }
  return logs.map((entry) => ({ ...entry, delta: deltas.get(entry)! }))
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
  const revenue = serviceRevenueBySeller(settle([
    // Before the window: sets the starting point, earns nothing.
    log('01', SELLER_A, v5([['model-a', 1_000n]]), 50),
    log('01', SELLER_A, v5([['model-a', 1_500n], ['model-b', 200n]]), 120),
    log('01', SELLER_A, v5([['model-a', 1_800n], ['model-b', 200n]]), 150),
    // Another channel of the same seller, first settled in the window: counts in full.
    log('02', SELLER_A, v4([['model-b', 900n]]), 130),
    // After the window: ignored.
    log('01', SELLER_A, v5([['model-a', 9_000n]]), 250),
    log('03', SELLER_B, v3([['model-c', 40n]]), 160),
  ]), window)
  const a = revenue.get(getAddress(SELLER_A))!
  assert.equal(a.get(getServiceMetadataId('model-a').toLowerCase()), 800n)
  assert.equal(a.get(getServiceMetadataId('model-b').toLowerCase()), 1_100n)
  assert.equal(revenue.get(getAddress(SELLER_B))!.get(getServiceMetadataId('model-c').toLowerCase()), 40n)
})

test('orders logs by block and log index before subtracting', () => {
  const revenue = serviceRevenueBySeller(settle([
    log('01', SELLER_A, v5([['model-a', 300n]]), 120, 2),
    log('01', SELLER_A, v5([['model-a', 100n]]), 120, 1),
  ]), { fromBlock: 100, toBlock: 200 })
  assert.equal(revenue.get(getAddress(SELLER_A))!.get(getServiceMetadataId('model-a').toLowerCase()), 300n)
})

test('one sweep before the window sets each window channel\'s starting point', () => {
  const window = { fromBlock: 1_000_000, toBlock: 1_000_100 }
  // The settlement moved 500: the channel stood at 1,000 before the window.
  const inWindow = [log('01', SELLER_A, v5([['model-a', 1_500n]]), 1_000_050, 0, 500n)]
  const lookback = settle([
    log('01', SELLER_A, v5([['model-a', 400n]]), 900_010),
    // A later settlement that left model-a out: its last amount still stands.
    log('01', SELLER_A, v5([['model-b', 50n]]), 900_020),
    log('01', SELLER_A, v5([['model-a', 1_000n]]), 950_000),
    // Another channel that does not settle in the window is not a predecessor of anything.
    log('02', SELLER_B, v5([['model-a', 9_000n]]), 950_001),
  ])
  const predecessors = channelPredecessors(lookback, inWindow, window.fromBlock)
  assert.deepEqual([...predecessors.keys()], ['0x' + '01'.repeat(32)])
  const revenue = serviceRevenueBySeller(inWindow, window, predecessors)
  assert.equal(revenue.get(getAddress(SELLER_A))!.get(getServiceMetadataId('model-a').toLowerCase()), 500n)
  // A channel idle for longer than the sweep: its cumulative 1,500 carries spend from before the window, and it earns
  // only the 500 its delta moved.
  assert.equal(serviceRevenueBySeller(inWindow, window).get(getAddress(SELLER_A))!.get(getServiceMetadataId('model-a').toLowerCase()), 500n)
})

test('a channel whose predecessor predates the lookback never credits pre-window spend to a service', () => {
  const window = { fromBlock: 100, toBlock: 200 }
  const id = (name: string) => getServiceMetadataId(name).toLowerCase()
  // Two services, no predecessor: model-a's 1,000 is all from before the window; the 300 moved is model-b's. Each is
  // credited only what the delta proves (300 less the other's growth): model-a nothing, and model-b nothing either,
  // since its 300 could be model-a's. The 300 still counts in the total.
  const stale = [log('01', SELLER_A, v5([['model-a', 1_000n], ['model-b', 300n]]), 150, 0, 300n)]
  const revenue = serviceRevenueBySeller(stale, window)
  assert.equal(revenue.get(getAddress(SELLER_A)), undefined)
  assert.equal(settledTotal(stale, window), 300n)
  // With the predecessor known, the growth matches the delta and each service earns its growth.
  const known = serviceRevenueBySeller(stale, window, new Map([['0x' + '01'.repeat(32), new Map([[id('model-a'), 1_000n]])]]))
  assert.deepEqual([...known.get(getAddress(SELLER_A))!], [[id('model-b'), 300n]])
  // One service with an unknown start: the whole delta is that service's, never more.
  const single = serviceRevenueBySeller([log('02', SELLER_A, v5([['model-a', 5_000n]]), 150, 0, 700n)], window)
  assert.equal(single.get(getAddress(SELLER_A))!.get(id('model-a')), 700n)
})

test('spend no service is credited with still counts in the total: 10 of 10 + 80 + 10 is not above 10%', async () => {
  const window = { fromBlock: 100, toBlock: 200 }
  const read = (modelAmount: bigint) => readSettledVolume({
    provider: {} as never, channelsAddress: '0x' + '0c'.repeat(20), channelsDeployBlock: 0, blocks: window, lookbackFromBlock: 100,
    scan: async () => settle([
      log('01', SELLER_A, v5([['Model-A', modelAmount]]), 110),
      log('02', SELLER_B, v5([['other', 80n]]), 120),
      // Metadata no decoder reads: 10 settled, attributed to no service.
      log('03', SELLER_B, '0x', 130, 0, 10n),
    ]),
  })
  const exact = modelUsageShare(await read(10n), 'model-a', ['Model-A'])
  assert.deepEqual([exact.modelVolume, exact.totalVolume, exact.shareBps, exact.topUsed], [10n, 100n, 1_000n, false])
  const above = modelUsageShare(await read(11n), 'model-a', ['Model-A'])
  assert.deepEqual([above.modelVolume, above.totalVolume, above.topUsed], [11n, 101n, true])
})

test('the settled volume is read in two bounded scans, however many channels settled', async () => {
  const window = { fromBlock: 2_000, toBlock: 2_999 }
  const channels = Array.from({ length: 300 }, (_, index) => index.toString(16).padStart(2, '0').slice(-2) + index.toString(16).padStart(4, '0'))
  const inWindow = channels.map((channel, index) => ({ ...log('00', SELLER_A, v5([['model-a', 300n]]), 2_000 + index, 0, 200n), channelId: `0x${channel.padEnd(64, '0')}` }))
  const before = channels.map((channel, index) => ({ ...log('00', SELLER_A, v5([['model-a', 100n]]), 1_500 + index, 0, 100n), channelId: `0x${channel.padEnd(64, '0')}` }))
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

test('streaming readSettledVolume over provider.getLogs matches serviceRevenueBySeller and skips non-window lookback channels', async () => {
  const iface = new Interface(CHANNEL_SETTLED_ABI)
  const ev = iface.getEvent('ChannelSettled')!
  const buyer = '0x' + '11'.repeat(20)
  const makeRaw = (entry: ChannelSettledLog) => {
    const encoded = iface.encodeEventLog(ev, [entry.channelId, buyer, entry.seller, 0n, entry.delta, 0n, 0n, entry.metadata])
    return { topics: encoded.topics, data: encoded.data, blockNumber: entry.blockNumber, index: entry.logIndex }
  }
  const allEntries: ChannelSettledLog[] = [
    // Unrelated old channel in lookback with malformed metadata: must be skipped by topic filter before decoding.
    log('99', SELLER_B, '0xdeadbeef', 150, 0, 500n),
    // Predecessor of channel 01 before the window.
    log('01', SELLER_A, v5([['Model-A', 100n]]), 160, 0, 100n),
    // Window settlements: channel 01 grows by 250, channel 02 has unattributed delta 50.
    log('01', SELLER_A, v5([['Model-A', 350n]]), 210, 1, 250n),
    log('02', SELLER_B, '0x', 220, 0, 50n),
  ]
  const rawLogs = allEntries.map(makeRaw)
  const queried: Array<[number, number]> = []
  const provider = {
    async getLogs(filter: { fromBlock: number; toBlock: number }) {
      queried.push([filter.fromBlock, filter.toBlock])
      return rawLogs.filter((l) => l.blockNumber >= filter.fromBlock && l.blockNumber <= filter.toBlock)
    },
  }
  const window = { fromBlock: 200, toBlock: 299 }
  const streamed = await readSettledVolume({
    provider: provider as never,
    channelsAddress: '0x' + '0c'.repeat(20),
    channelsDeployBlock: 100,
    blocks: window,
    lookbackFromBlock: 120,
    chunkBlocks: 40,
  })
  const reference = settledVolume(
    serviceRevenueBySeller(
      allEntries.filter((e) => e.blockNumber >= window.fromBlock),
      window,
      channelPredecessors(allEntries.filter((e) => e.blockNumber < window.fromBlock), allEntries.filter((e) => e.blockNumber >= window.fromBlock), window.fromBlock),
    ),
    settledTotal(allEntries.filter((e) => e.blockNumber >= window.fromBlock), window),
    settledTotalBySeller(allEntries.filter((e) => e.blockNumber >= window.fromBlock), window),
  )
  assert.equal(streamed.total, reference.total)
  assert.deepEqual([...streamed.byService], [...reference.byService])
  assert.equal(streamed.byService.get(getServiceMetadataId('Model-A').toLowerCase()), 250n)
  assert.equal(streamed.total, 300n)
  assert.equal(streamed.bySeller.get(getAddress(SELLER_A))?.total, 250n)
  assert.equal(streamed.bySeller.get(getAddress(SELLER_A))?.byService.get(getServiceMetadataId('Model-A').toLowerCase()), 250n)
  assert.equal(streamed.bySeller.get(getAddress(SELLER_B))?.total, 50n)
  assert.equal(streamed.bySeller.get(getAddress(SELLER_B))?.byService.size, 0)
  assert.ok(queried.length >= 4)
})

test('per-seller share flags strictly above 20% of that seller\'s own volume, independent of network share', async () => {
  const window = { fromBlock: 100, toBlock: 200 }
  // Seller A has 100% of its volume on Model-A (even though Model-A is <1% of the whole network).
  // Seller B has huge volume on other (99,000), 200 on Model-A and 800 unattributed (so 200 / 100,000 = 0.2%).
  const volume = await readSettledVolume({
    provider: {} as never, channelsAddress: '0x' + '0c'.repeat(20), channelsDeployBlock: 0, blocks: window, lookbackFromBlock: 100,
    scan: async () => settle([
      log('01', SELLER_A, v5([['Model-A', 201n], ['other', 799n]]), 110),
      log('02', SELLER_B, v5([['Model-A', 200n], ['other', 99_000n]]), 120),
      log('03', SELLER_B, '0x', 130, 0, 800n),
    ]),
  })
  // Network-wide Model-A is only 401 / 101,000 (~0.4%), not > 10%.
  assert.equal(modelUsageShare(volume, 'model-a', ['Model-A']).topUsed, false)
  // Seller A: 201 / 1,000 = 20.1% > 20% -> topUsed true.
  const shareA = sellerModelUsageShare(volume, SELLER_A, 'model-a', ['Model-A'])
  assert.deepEqual([shareA.seller, shareA.modelVolume, shareA.totalVolume, shareA.shareBps, shareA.topUsed], [getAddress(SELLER_A), 201n, 1_000n, 2_010n, true])
  // Seller B: 200 / 100,000 = 0.2% <= 20% -> topUsed false (including Seller B's 800 unattributed delta).
  const shareB = sellerModelUsageShare(volume, SELLER_B, 'model-a', ['Model-A'])
  assert.deepEqual([shareB.seller, shareB.modelVolume, shareB.totalVolume, shareB.shareBps, shareB.topUsed], [getAddress(SELLER_B), 200n, 100_000n, 20n, false])
  // Exact 20% boundary on a single seller is false; 20% + 1 unit is true; zero-volume seller is false.
  const boundary = (modelAmt: bigint, otherAmt: bigint, unattributed = 0n) => settledVolume(
    new Map([[getAddress(SELLER_A), new Map([[getServiceMetadataId('Model-A').toLowerCase(), modelAmt], [getServiceMetadataId('other').toLowerCase(), otherAmt]])]]),
    modelAmt + otherAmt + unattributed,
    new Map([[getAddress(SELLER_A), modelAmt + otherAmt + unattributed]]),
  )
  assert.equal(sellerModelUsageShare(boundary(200n, 800n), SELLER_A, 'model-a', ['Model-A']).topUsed, false)
  assert.equal(sellerModelUsageShare(boundary(201n, 800n), SELLER_A, 'model-a', ['Model-A']).topUsed, true)
  assert.equal(sellerModelUsageShare(boundary(200n, 700n, 100n), SELLER_A, 'model-a', ['Model-A']).topUsed, false)
  assert.equal(sellerModelUsageShare(boundary(200n, 800n), SELLER_B, 'model-a', ['Model-A']).topUsed, false)
})

/** A chain whose block `n` is at second `times[n]`. */
const chainAt = (times: number[]) => ({
  getBlockNumber: async () => times.length - 1,
  getBlock: async (block: unknown) => (times[Number(block)] === undefined ? null : { timestamp: times[Number(block)]! }),
}) as unknown as Parameters<typeof epochBlockRange>[0]

test('an epoch that has not started, or got no block, has no blocks, and its volume is empty without a scan', async () => {
  const window = { startedAt: 100, endsAt: 200 }
  assert.deepEqual(await epochBlockRange(chainAt([50, 100, 150, 199, 200, 250]), window), { fromBlock: 1, toBlock: 3 })
  assert.deepEqual(await epochBlockRange(chainAt([50, 100, 150]), window), { fromBlock: 1, toBlock: 2 }, 'the head while it runs')
  assert.equal(await epochBlockRange(chainAt([50, 99]), window), null, 'a future epoch')
  assert.equal(await epochBlockRange(chainAt([50, 99, 200, 250]), window), null, 'no block was made in it')
  assert.equal(await epochBlockRange(chainAt([50, 99, 200]), window), null, 'nor when the next epoch\'s first block is the head')
  const unrecorded = { epochPeriod: async () => ({ startBlock: 0, endBlock: 0 }) }
  const blocks = await epochBlocks(unrecorded, chainAt([50, 99]), 7n, window)
  const volume = await readSettledVolume({
    provider: {} as Parameters<typeof readSettledVolume>[0]['provider'], channelsAddress: SELLER_A, channelsDeployBlock: 0, blocks, lookbackFromBlock: 0,
    scan: async () => { throw new Error('nothing to scan') },
  })
  assert.deepEqual(volume, { byService: new Map(), total: 0n, bySeller: new Map() })
})

test('an unreadable head block is an error, never a guessed epoch end', async () => {
  const provider = { getBlockNumber: async () => 3, getBlock: async () => null } as unknown as Parameters<typeof epochBlockRange>[0]
  await assert.rejects(epochBlockRange(provider, { startedAt: 100, endsAt: 200 }), /block 3 not found/)
})

test('a service listed twice in one settlement counts once, at its highest cumulative amount', async () => {
  const logs = [
    log('01', SELLER_A, v5([['model-a', 100n]]), 10, 0, 100n),
    log('01', SELLER_A, v5([['model-a', 150n], ['model-a', 160n], ['model-a', 160n], ['model-b', 40n]]), 20, 0, 100n),
  ]
  const revenue = serviceRevenueBySeller(logs, { fromBlock: 15, toBlock: 30 }).get(getAddress(SELLER_A))!
  assert.deepEqual([revenue.get(getServiceMetadataId('model-a')), revenue.get(getServiceMetadataId('model-b'))], [60n, 40n])
  // The streamed read agrees.
  const channels = getAddress('0x' + 'c3'.repeat(20))
  const iface = new Interface(CHANNEL_SETTLED_ABI)
  const raw = logs.map((entry) => ({
    ...iface.encodeEventLog('ChannelSettled', [entry.channelId, SELLER_B, entry.seller, 0n, entry.delta, 0n, 0n, entry.metadata]), blockNumber: entry.blockNumber, index: entry.logIndex,
  }))
  const provider = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => raw.filter((entry) => entry.blockNumber >= fromBlock && entry.blockNumber <= toBlock) }
  const volume = await readSettledVolume({
    provider: provider as unknown as Parameters<typeof readSettledVolume>[0]['provider'], channelsAddress: channels, channelsDeployBlock: 0,
    blocks: { fromBlock: 15, toBlock: 30 }, lookbackFromBlock: 0,
  })
  assert.deepEqual(volume.bySeller.get(getAddress(SELLER_A)), { byService: revenue, total: 100n })
})

test('a seller address is one seller however it is cased', () => {
  const id = getServiceMetadataId('model-a')
  const [lower, checksummed] = [SELLER_A.toLowerCase(), getAddress(SELLER_A)]
  const volume = settledVolume(
    new Map([[lower, new Map([[id, 30n]])], [checksummed, new Map([[id, 20n]])]]), 90n, new Map([[lower, 60n], [checksummed, 30n]]),
  )
  assert.deepEqual([...volume.bySeller], [[checksummed, { byService: new Map([[id, 50n]]), total: 90n }]])
  assert.deepEqual([volume.byService.get(id), volume.total], [50n, 90n])
})
