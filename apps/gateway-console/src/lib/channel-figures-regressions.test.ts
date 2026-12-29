import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { ToastProvider } from '@antseed/ui'
import type { Channel, Wallet } from '../api/types'
import { AddFunds } from '../wallet/AddFunds'
import { CHANNEL_CLOSE_GRACE_MS, formatReturns, isPendingExact, pendingSpend, withdrawableSummary } from './channels'
import { formatUsd, usdcToNumber } from './format'
import { acceptedChannels, OperatorPreflightError } from './operator'
import { qk } from './queries'

const NOW = 1_700_000_000_000
const BUYER = `0x${'1a'.repeat(20)}`
const CANONICAL = `0x${'c0'.repeat(20)}`
const DEPOSITS = `0x${'d1'.repeat(20)}` as const
const ZERO = `0x${'00'.repeat(20)}` as const

function channel(extra: Partial<Channel>): Channel {
  return {
    channelId: `0x${'11'.repeat(32)}`,
    peerId: 'aa'.repeat(20),
    sellerName: 'Example Seller',
    status: 'active',
    reserved: '1.000000',
    spent: '0.000000',
    settled: '0.000000',
    openedAt: NOW - 3_600_000,
    canCooperativeClose: true,
    closeRequestedAt: null,
    contract: CANONICAL,
    ...extra,
  }
}

function renderAddFunds(wallet: Wallet, channels: Channel[]): string {
  const client = new QueryClient()
  client.setQueryData(qk.channels('ws_1', false), { channels, unconfirmed: false, landing: false })
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ToastProvider, null, createElement(AddFunds, { wallet, chain: undefined, workspaceId: 'ws_1' })),
    ),
  )
}

describe('channel figure precision and contract lookup', () => {
  it('marks spend approximate when an open or retired channel has signed past its reserve', () => {
    const over = channel({
      status: 'active',
      closeRequestedAt: null,
      canCooperativeClose: false,
      reserved: '1.000000',
      settled: '0.200000',
      spent: '1.500000',
    })
    expect(isPendingExact([over], '0.800000')).toBe(false)
  })

  it('marks spend and returns approximate when on-chain settled exceeds locally recorded spend', () => {
    const staleLocal = channel({
      reserved: '2.000000',
      settled: '1.500000',
      spent: '0.500000',
    })
    expect(isPendingExact([staleLocal], '0.500000')).toBe(false)
    expect(formatReturns(staleLocal)).toBe('up to $0.50')
  })

  it('marks the Add funds workspace balance approximate when the wallet snapshot is stale', () => {
    const wallet: Wallet = {
      buyerIdentity: 'default',
      address: BUYER,
      available: '10.000000',
      reserved: '5.000000',
      walletUsdc: '0.000000',
      creditLimit: null,
      operator: BUYER,
      stale: true,
      deposit: { mode: 'off', status: 'stopped', lastTxHash: null, event: null },
    }
    const html = renderAddFunds(wallet, [channel({ reserved: '5.000000', settled: '0.000000', spent: '0.000000' })])
    expect(html).toContain('About $15.00')
  })

  it('does not round return amounts upward, collapse unsettled ranges, or show unconfirmed returns as exact', () => {
    const halfCent = channel({
      status: 'withdrawable',
      closeRequestedAt: NOW - CHANNEL_CLOSE_GRACE_MS - 1_000,
      reserved: '0.015000',
      settled: '0.000000',
      spent: '0.000000',
    })
    expect(formatReturns(halfCent)).not.toBe('$0.02')
    expect(formatUsd(withdrawableSummary([halfCent]).amount)).not.toBe('$0.02')

    const almostDollar = channel({ reserved: '1.000000', settled: '0.005000', spent: '0.005000' })
    expect(formatReturns(almostDollar)).not.toBe('$1.00')

    const smallUnsettled = channel({ reserved: '1.000000', settled: '0.000000', spent: '0.004900' })
    expect(formatReturns(smallUnsettled)).not.toBe('$1.00')

    const unconfirmed = channel({ reserved: '4.000000', settled: null, spent: '0.000000' })
    expect(formatReturns(unconfirmed)).toMatch(/^About /)
  })

  it('keeps decimal arithmetic exact at zero balance, sub-cent thresholds, and large uint128 reserves', () => {
    const fullySigned = channel({ reserved: '0.300000', settled: '0.100000', spent: '0.300000' })
    const owned = Math.max(0, usdcToNumber('0.000000') + usdcToNumber('0.200000') - pendingSpend([fullySigned]))
    expect(formatUsd(owned)).toBe('$0.00')

    const tenthCent = channel({ reserved: '0.300000', settled: '0.299900', spent: '0.299900' })
    expect(formatReturns(tenthCent)).toBe('$0.0001')

    const largeReserve = channel({ reserved: '100000000000000000.000000', settled: '0.000000', spent: '5.000000' })
    expect(isPendingExact([largeReserve], '100000000000000005.000000')).toBe(false)

    const largeClosingOver = channel({
      status: 'closing',
      closeRequestedAt: NOW - 60_000,
      reserved: '100000000000000000.000000',
      settled: '0.000000',
      spent: '100000000000000005.000000',
    })
    expect(isPendingExact([largeClosingOver], '100000000000000000.000000')).toBe(false)
  })

  it('rejects a zero registry address without calling channels() on it', async () => {
    const calls: string[] = []
    const read = async (address: `0x${string}`, getter: 'registry' | 'channels' | 'channelsContract'): Promise<`0x${string}`> => {
      calls.push(`${address}:${getter}`)
      if (getter === 'registry') return ZERO
      throw new Error('execution reverted')
    }
    await expect(acceptedChannels(DEPOSITS, read)).rejects.toBeInstanceOf(OperatorPreflightError)
    expect(calls).toEqual([`${DEPOSITS}:registry`])
  })
})
