import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { encodeMetadata, getServiceMetadataId, type VerificationV2Suite } from '@antseed/node/payments'
import { getAddress, type Provider } from 'ethers'
import type { ChannelSettledLog } from '../../usage-share.js'
import { previousEpochVolume, settledVolumeCachePath, type SettledVolumeCacheV1 } from './judge-epoch.js'

const CHANNELS = '0x' + '0c'.repeat(20)
const SELLER = '0x' + 'a1'.repeat(20)

const settled = (amount: bigint, blockNumber: number, delta: bigint): ChannelSettledLog => ({
  channelId: '0x' + '01'.repeat(32), seller: SELLER, blockNumber, logIndex: 0, delta,
  metadata: encodeMetadata({
    cumulativeInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 1n,
    services: [{
      serviceId: getServiceMetadataId('example-model'), cumulativeAmount: amount, cumulativeInputTokens: 0n,
      cumulativeCachedInputTokens: 0n, cumulativeOutputTokens: 0n, cumulativeRequestCount: 1n, cumulativeOutputImages: 0n,
    }],
  }),
})

const suite = {
  registry: { epochStartTime: async (epoch: bigint) => 1_000n * epoch },
  boundaries: { epochPeriod: async (epoch: bigint) => ({ startBlock: 100n * epoch, endBlock: 100n * epoch + 99n }) },
} as unknown as VerificationV2Suite

test('a finished epoch\'s settled volume is read once, then served from its cache, keyed by chain, channels and epoch', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'antseed-volume-'))
  t.after(() => rm(cacheDir, { recursive: true, force: true }))
  const scans: Array<[number, number]> = []
  const scan = async (from: number, to: number) => {
    scans.push([from, to])
    return [settled(400n, 450, 400n), settled(1_000n, 520, 600n)].filter((entry) => entry.blockNumber >= from && entry.blockNumber <= to)
  }
  const read = (overrides: { chainId?: bigint; channelsAddress?: string } = {}) => previousEpochVolume({
    suite, provider: {} as Provider, epoch: 6n, chainId: overrides.chainId ?? 31337n, channelsAddress: overrides.channelsAddress ?? CHANNELS,
    channelsDeployBlock: 0, cacheDir, lookbackBlocks: 200, scan,
  })
  const first = await read()
  assert.equal(first!.cached, false)
  assert.equal(first!.epoch, 5n)
  // Epoch 5 is blocks 500-599; its one settlement counts from the channel's predecessor (block 450), 200 blocks back.
  assert.deepEqual(scans, [[500, 599], [300, 499]])
  assert.equal(first!.volume.total, 600n)
  const file = JSON.parse(await readFile(settledVolumeCachePath(cacheDir, 31337n, CHANNELS, 5n), 'utf8')) as SettledVolumeCacheV1
  assert.equal(file.version, 3)
  assert.equal(file.kind, 'antseed-verifier-settled-volume')
  assert.equal(file.total, '600')
  assert.equal(file.bySeller[getAddress(SELLER)]?.total, '600')

  scans.length = 0
  const again = await read()
  assert.equal(again!.cached, true)
  assert.equal(again!.volume.total, 600n)
  assert.deepEqual([...again!.volume.byService], [...first!.volume.byService])
  assert.equal(again!.volume.bySeller.get(getAddress(SELLER))?.total, 600n)
  assert.equal(again!.volume.bySeller.get(getAddress(SELLER))?.byService.get(getServiceMetadataId('example-model').toLowerCase()), 600n)
  assert.deepEqual(scans, [], 'the cached epoch is not scanned again')

  // Another chain or channels contract is another key.
  await read({ chainId: 8453n })
  await read({ channelsAddress: '0x' + '0d'.repeat(20) })
  assert.equal(scans.length, 4)
  assert.equal(await previousEpochVolume({ suite, provider: {} as Provider, epoch: 0n, chainId: 1n, channelsAddress: CHANNELS, channelsDeployBlock: 0 }), null)
})
