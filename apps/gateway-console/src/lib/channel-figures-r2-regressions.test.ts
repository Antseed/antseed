import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import {
  ContractFunctionExecutionError,
  HttpRequestError,
  InternalRpcError,
  LimitExceededRpcError,
  TimeoutError,
} from 'viem'
import { ToastProvider } from '@antseed/ui'
import type { Channel, Me, Wallet, WorkspaceSummary } from '../api/types'
import { ConsoleContext } from '../app/context'
import WalletPage from '../pages/Wallet'
import { AddFunds } from '../wallet/AddFunds'
import { ACCEPTED_CHANNELS_ABI } from '../wallet/operator-abi'
import { ZERO_ADDRESS } from './chain'
import { formatReturns, withdrawableSummary } from './channels'
import { formatUsd, usdcToBaseUnits } from './format'
import { acceptedChannels, OperatorPreflightError } from './operator'
import { qk } from './queries'

const NOW = 1_700_000_000_000
const BUYER = `0x${'1a'.repeat(20)}`
const CANONICAL = `0x${'c0'.repeat(20)}` as const
const DEPOSITS = `0x${'d1'.repeat(20)}` as const
const LEGACY_CHANNELS = `0x${'f1'.repeat(20)}` as const

function channel(extra: Partial<Channel> = {}): Channel {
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

function wallet(extra: Partial<Wallet> = {}): Wallet {
  return {
    buyerIdentity: 'default',
    address: BUYER,
    available: '0.000000',
    reserved: '1.000000',
    walletUsdc: '0.000000',
    creditLimit: null,
    operator: BUYER,
    deposit: { mode: 'off', status: 'stopped', lastTxHash: null, event: null },
    ...extra,
  }
}

function renderAddFunds(info: Wallet, channels: Channel[], balance: string): string {
  const client = new QueryClient()
  client.setQueryData(qk.channels('ws_1', false), { channels, unconfirmed: false, landing: false, balance })
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ToastProvider, null, createElement(AddFunds, { wallet: info, chain: undefined, workspaceId: 'ws_1' })),
    ),
  )
}

function renderWalletPage(info: Wallet, channels: Channel[], balance: string): string {
  const prevWindow = (globalThis as { window?: unknown }).window
  ;(globalThis as { window?: unknown }).window = {
    location: { pathname: '/console/wallet', search: '', hash: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
  }
  try {
    const client = new QueryClient()
    client.setQueryData(qk.wallet('ws_1'), info)
    client.setQueryData(qk.channels('ws_1', false), { channels, unconfirmed: false, landing: false, balance })
    const ws: WorkspaceSummary = { id: 'ws_1', name: 'Workspace 1', isDefault: true }
    const me: Me = {
      member: {
        id: 'm1',
        label: 'Owner',
        email: null,
        orgRole: 'owner',
        status: 'active',
        credentials: [],
        limits: { daily: null, weekly: null, monthly: null, total: null },
        routingPolicy: null,
        maxKeys: null,
        createdAt: NOW,
      },
      workspaces: [{ workspace: ws, role: 'admin' }],
    }
    return renderToStaticMarkup(
      createElement(
        ConsoleContext.Provider,
        {
          value: {
            me,
            workspace: ws,
            workspaceRole: 'admin',
            viewer: { orgRole: 'owner', workspaceRole: 'admin' },
            setWorkspaceId: () => {},
          },
        },
        createElement(QueryClientProvider, { client }, createElement(ToastProvider, null, createElement(WalletPage))),
      ),
    )
  } finally {
    ;(globalThis as { window?: unknown }).window = prevWindow
  }
}

describe('acceptedChannels error handling and uint128 figure formatting', () => {
  it('does not fall back to channelsContract on transient RPC errors', async () => {
    const transientErrors = [
      new ContractFunctionExecutionError(
        new HttpRequestError({ url: 'http://127.0.0.1:8545', status: 502, details: 'Bad Gateway' }),
        { abi: ACCEPTED_CHANNELS_ABI, functionName: 'registry', contractAddress: DEPOSITS },
      ),
      new ContractFunctionExecutionError(
        new HttpRequestError({ url: 'http://127.0.0.1:8545', status: 429, details: 'Too Many Requests' }),
        { abi: ACCEPTED_CHANNELS_ABI, functionName: 'registry', contractAddress: DEPOSITS },
      ),
      new ContractFunctionExecutionError(
        new TimeoutError({ body: {}, url: 'http://127.0.0.1:8545' }),
        { abi: ACCEPTED_CHANNELS_ABI, functionName: 'registry', contractAddress: DEPOSITS },
      ),
      new ContractFunctionExecutionError(
        new InternalRpcError(new Error('internal error')),
        { abi: ACCEPTED_CHANNELS_ABI, functionName: 'registry', contractAddress: DEPOSITS },
      ),
      new ContractFunctionExecutionError(
        new LimitExceededRpcError(new Error('rate limited')),
        { abi: ACCEPTED_CHANNELS_ABI, functionName: 'registry', contractAddress: DEPOSITS },
      ),
    ]

    for (const error of transientErrors) {
      const calls: string[] = []
      const read = async (address: `0x${string}`, getter: 'registry' | 'channels' | 'channelsContract'): Promise<`0x${string}`> => {
        calls.push(`${address}:${getter}`)
        if (address === DEPOSITS && getter === 'registry') throw error
        if (address === DEPOSITS && getter === 'channelsContract') return LEGACY_CHANNELS
        throw new Error('unexpected call')
      }
      await expect(acceptedChannels(DEPOSITS, read)).rejects.toBeInstanceOf(OperatorPreflightError)
      expect(calls).toEqual([`${DEPOSITS}:registry`])
    }
  })

  it('rejects the zero deposits address without querying the chain', async () => {
    const calls: string[] = []
    const read = async (address: `0x${string}`, getter: 'registry' | 'channels' | 'channelsContract'): Promise<`0x${string}`> => {
      calls.push(`${address}:${getter}`)
      throw new Error('unexpected call')
    }
    await expect(acceptedChannels(ZERO_ADDRESS, read)).rejects.toBeInstanceOf(OperatorPreflightError)
    expect(calls).toEqual([])
  })

  it('formats large uint128 base-unit amounts without rounding upward or losing precision', () => {
    expect(formatUsd(35_184_372_088_832_510_000n)).toBe('$35,184,372,088,832.51')
    expect(formatUsd(100_000_000_000_000_009_000_000n)).toBe('$100,000,000,000,000,009.00')
    expect(formatUsd(100_000_000_000_000_000_000_000n)).toBe('$100,000,000,000,000,000.00')

    const settledLarge = channel({
      status: 'withdrawable',
      reserved: '100000000000000014.000000',
      settled: '5.000000',
      spent: '5.000000',
    })
    expect(formatReturns(settledLarge)).toBe('$100,000,000,000,000,009.00')
    expect(formatUsd(withdrawableSummary([settledLarge]).amount)).toBe('$100,000,000,000,000,009.00')

    const unsettledLarge = channel({
      reserved: '100000000000000000.000000',
      settled: '0.000000',
      spent: '2.000000',
    })
    expect(formatReturns(unsettledLarge)).toBe('$99,999,999,999,999,998.00–$100,000,000,000,000,000.00')

    const ownedHtml = renderAddFunds(
      wallet({ reserved: '100000000000000014.000000' }),
      [channel({ reserved: '100000000000000014.000000', settled: '0.000000', spent: '5.000000' })],
      '0 100000000000000014000000',
    )
    expect(/gc-fund-balance__value">([^<]+)</.exec(ownedHtml)?.[1]).toBe('$100,000,000,000,000,009.00')
  })

  it('keeps Wallet pending display exact on large uint128 amounts without rounding safe-integer spend down', () => {
    const halfCent = channel({ reserved: '1.000000', settled: '0.000000', spent: '0.015000' })
    const halfCentHtml = renderWalletPage(wallet({ reserved: '1.000000' }), [halfCent], `0 ${usdcToBaseUnits('1.000000')}`)
    expect(/Authorized, not yet charged<\/[^>]+><[^>]+>([^<]+)</.exec(halfCentHtml)?.[1]).toBe('$0.02')

    const largePending = channel({
      reserved: '100000000000000009.000000',
      settled: '0.000000',
      spent: '100000000000000009.000000',
    })
    const largeHtml = renderWalletPage(
      wallet({ reserved: '100000000000000009.000000' }),
      [largePending],
      '0 100000000000000009000000',
    )
    expect(/Authorized, not yet charged<\/[^>]+><[^>]+>([^<]+)</.exec(largeHtml)?.[1]).toBe('$100,000,000,000,000,009.00')
  })
})
