import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider, type Query, type QueryObserverOptions } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import type { Wallet } from '../api/types'
import { qk, useWallet } from './queries'

/** The interval `useWallet` polls at with this wallet in the cache. */
function pollingOf(wallet: Partial<Wallet>): unknown {
  const client = new QueryClient()
  client.setQueryData(qk.wallet('ws_team'), wallet)
  const Probe = () => { useWallet('ws_team'); return null }
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)))
  const query = client.getQueryCache().find({ queryKey: qk.wallet('ws_team') }) as Query
  const { refetchInterval } = query.options as QueryObserverOptions
  return typeof refetchInterval === 'function' ? refetchInterval(query) : refetchInterval
}

it('keeps polling a wallet with USDC that refuses automatic deposits', () => {
  const event = { reason: 'unsupported-wallet', seq: 1, phase: 'error' as const, amount: '25.000000', txHash: null, error: null, at: 1 }
  const wallet = { available: '0.000000', reserved: '0.000000', walletUsdc: '10.000000', creditLimit: null, deposit: { mode: 'background' as const, status: 'error', lastTxHash: null, event } }
  expect(pollingOf(wallet)).toBe(5_000)
  // More than the credit limit leaves room for: the user can still add part of it.
  expect(pollingOf({ ...wallet, creditLimit: '5.000000' })).toBe(5_000)
  expect(pollingOf({ ...wallet, walletUsdc: '0.000000' })).toBe(false)
})
