import { describe, expect, it } from 'vitest'
import { BASE_PUBLIC_RPC_URLS } from '@antseed/wallet-config'
import { baseRpcUrls } from './rpc-urls'

describe('baseRpcUrls', () => {
  it('keeps the shared public endpoints behind a gateway URL', () => {
    const urls = baseRpcUrls(BASE_PUBLIC_RPC_URLS[0]!)
    expect(urls[0]).toBe(BASE_PUBLIC_RPC_URLS[0])
    expect(urls.length).toBeGreaterThan(1)
    for (const url of BASE_PUBLIC_RPC_URLS) expect(urls).toContain(url)
  })

  it('does not repeat a gateway URL that is already in the shared list', () => {
    const urls = baseRpcUrls(BASE_PUBLIC_RPC_URLS[0]!)
    expect(urls).toHaveLength(BASE_PUBLIC_RPC_URLS.length)
  })

  it('offers the shared endpoints when the gateway sends none', () => {
    expect(baseRpcUrls(null)).toEqual([...BASE_PUBLIC_RPC_URLS])
  })

  it('prepends an endpoint that is not in the shared list', () => {
    const urls = baseRpcUrls('https://rpc.example')
    expect(urls[0]).toBe('https://rpc.example')
    expect(urls).toHaveLength(BASE_PUBLIC_RPC_URLS.length + 1)
  })
})
