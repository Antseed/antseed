import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// react-query polls only where there is a window, which it looks for when it loads.
vi.hoisted(() => { (globalThis as { window?: unknown }).window ??= {} })

import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { api } from '../api'
import type { ChainInfo } from '../api/types'
import { contractAddress } from './chain'
import { chainQuery } from './queries'

const DEPOSITS = `0x${'d1'.repeat(20)}`
const CHANNELS = `0x${'c2'.repeat(20)}`
const CHAIN: ChainInfo = { chainId: 8453, name: 'base-mainnet', rpcUrl: null, explorerUrl: null, contracts: { deposits: DEPOSITS } }

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

it('a mounted page gets the channels contract once its lookup is confirmed, and has the rest meanwhile', async () => {
  // The lookup takes four seconds: the first answer leaves the channels contract out.
  const startedAt = Date.now()
  const chain = vi.spyOn(api.wallet, 'chain').mockImplementation(async () => (
    Date.now() - startedAt < 4_000 ? { ...CHAIN, channelsPending: true } : { ...CHAIN, contracts: { ...CHAIN.contracts, channels: CHANNELS } }))
  const client = new QueryClient()
  const observer = new QueryObserver(client, chainQuery())
  const unmount = observer.subscribe(() => undefined)
  const contracts = () => [contractAddress(observer.getCurrentResult().data, 'deposits'), contractAddress(observer.getCurrentResult().data, 'channels')]
  await vi.advanceTimersByTimeAsync(3_000)
  expect(contracts()).toEqual([DEPOSITS, null])
  await vi.advanceTimersByTimeAsync(2_100)
  expect(contracts()).toEqual([DEPOSITS, CHANNELS])
  // Confirmed: kept for the visit.
  await vi.advanceTimersByTimeAsync(600_000)
  expect(chain).toHaveBeenCalledTimes(2)
  unmount()
  client.clear()
})
