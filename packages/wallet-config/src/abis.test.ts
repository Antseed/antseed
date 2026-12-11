import { describe, expect, it } from 'vitest'
import { encodeFunctionData } from 'viem'
import { COLONY_POOL_ABI } from './abis'

describe('colony pool ABI', () => {
  it('names the emissions contract on every pull and ANTS claim', () => {
    const source = '0x8000000000000000000000000000000000000008'
    const worker = '0x9000000000000000000000000000000000000009'
    // The selectors AntseedColonyPool exposes.
    expect(encodeFunctionData({ abi: COLONY_POOL_ABI, functionName: 'claimEpochEmissions', args: [source, [1n]] }).slice(0, 10)).toBe('0x5d7713de')
    expect(encodeFunctionData({ abi: COLONY_POOL_ABI, functionName: 'claimAnts', args: [source, [1n]] }).slice(0, 10)).toBe('0xce39dabb')
    expect(encodeFunctionData({ abi: COLONY_POOL_ABI, functionName: 'claimAntsFor', args: [worker, source, [1n]] }).slice(0, 10)).toBe('0x59418524')
  })
})
