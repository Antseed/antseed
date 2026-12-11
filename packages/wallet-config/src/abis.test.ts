import { describe, expect, it } from 'vitest'
import { encodeFunctionData } from 'viem'
import { COLONY_POOL_ABI, REGISTRY_EMISSIONS_ABI } from './abis'

describe('colony pool ABI', () => {
  it('encodes the reads that choose which emissions contract a pull names', () => {
    const source = '0x8000000000000000000000000000000000000008'
    // The selectors AntseedColonyPool and AntseedRegistry expose.
    expect(encodeFunctionData({ abi: COLONY_POOL_ABI, functionName: 'emissionsSource', args: [source] }).slice(0, 10)).toBe('0xca47288a')
    expect(encodeFunctionData({ abi: COLONY_POOL_ABI, functionName: 'registry' })).toBe('0x7b103999')
    expect(encodeFunctionData({ abi: REGISTRY_EMISSIONS_ABI, functionName: 'emissions' })).toBe('0x2267716c')
  })
})
