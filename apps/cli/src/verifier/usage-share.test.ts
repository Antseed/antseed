import assert from 'node:assert/strict'
import test from 'node:test'
import { AbiCoder, getAddress } from 'ethers'
import { encodeMetadata, getServiceMetadataId } from '@antseed/node/payments'
import { decodeSettledServices, serviceRevenueBySeller, type ChannelSettledLog } from './usage-share.js'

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
