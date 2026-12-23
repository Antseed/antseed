import { describe, expect, it } from 'vitest'
import type { Channel } from '../api/types'
import {
  CHANNEL_CLOSE_GRACE_MS, channelAction, channelStatusLabel, channelStatusTone, cooperativeCloseError, exitCommand, formatCountdown, formatFromChannels, formatReturns, isEntireBalanceLocked, pendingSpend,
  walletUsdcMessage, withdrawableSummary,
} from './channels'

const NOW = 1_700_000_000_000

function channel(extra: Partial<Channel>): Channel {
  return {
    channelId: '0xc', peerId: 'aa'.repeat(20), sellerName: 'Fake Seller', status: 'active', reserved: '2.000000', spent: '0.500000',
    openedAt: NOW, canCooperativeClose: true, closeRequestedAt: null, settled: '0.200000', contract: '0xc0', ...extra,
  }
}

describe('channelAction', () => {
  it('asks the seller first, then falls back to the on-chain close', () => {
    expect(channelAction(channel({}), false)).toBe('cooperative')
    expect(channelAction(channel({}), true)).toBe('on-chain')
    expect(channelAction(channel({ canCooperativeClose: false }), false)).toBe('on-chain')
  })
  it('offers nothing while closing and the withdrawal once the grace period ends', () => {
    expect(channelAction(channel({ status: 'closing', closeRequestedAt: NOW }), false)).toBe('none')
    expect(channelAction(channel({ status: 'withdrawable', closeRequestedAt: NOW }), false)).toBe('withdraw')
    expect(channelAction(channel({ status: 'settled' }), false)).toBe('none')
  })
  it('offers no on-chain step on a contract that cannot return the reserve', () => {
    const sellers = channel({ contract: null })
    expect([channelAction(sellers, false), channelAction(sellers, true)]).toEqual(['cooperative', 'none'])
    expect(channelAction({ ...sellers, status: 'withdrawable' }, false)).toBe('none')
    expect(withdrawableSummary([{ ...sellers, status: 'withdrawable' }]).count).toBe(0)
    // Not read from the chain yet, or from an older gateway that does not name the contract: the check before signing decides.
    const unknown = channel({ contract: undefined, status: 'withdrawable' })
    expect([channelAction(unknown, false), withdrawableSummary([unknown]).count]).toEqual(['withdraw', 1])
    expect(channelAction({ ...unknown, status: 'active', settled: null }, true)).toBe('on-chain')
  })
})

describe('status and countdown', () => {
  it('counts down to the withdrawal', () => {
    const closing = channel({ status: 'closing', closeRequestedAt: NOW })
    expect(channelStatusLabel(closing, NOW + 60_000)).toBe('closing · 14 min left')
    expect(channelStatusLabel(closing, NOW + CHANNEL_CLOSE_GRACE_MS - 30_000)).toBe('closing · 30 s left')
    expect(channelStatusLabel(channel({ status: 'withdrawable' }))).toBe('ready to withdraw')
    expect(formatCountdown(NOW - 1, NOW)).toBe('0 s')
  })
  it('announces no withdrawal from a contract that only the seller names', () => {
    const sellers = channel({ status: 'withdrawable', closeRequestedAt: NOW, contract: null })
    expect([channelStatusLabel(sellers, NOW), channelStatusTone(sellers)]).toEqual(['closing', 'info'])
    expect(channelStatusLabel({ ...sellers, status: 'closing' }, NOW)).toBe('closing')
    // An older gateway does not name the contract.
    const unknown = { ...sellers, contract: undefined }
    expect([channelStatusLabel(unknown, NOW), channelStatusTone(unknown)]).toEqual(['ready to withdraw', 'warning'])
  })
})

it('names the workspace\'s wallet in the command for the gateway host', () => {
  expect(exitCommand('request', '0xc1', 'default')).toBe('antseed buyer channels request-close 0xc1 --identity default')
  expect(exitCommand('withdraw', '0xc1', 'team-a')).toBe('antseed buyer channels withdraw 0xc1 --identity team-a')
})

describe('balances', () => {
  it('sums unsettled spend over open channels only', () => {
    expect(pendingSpend([channel({}), channel({ status: 'settled', spent: '9.000000', settled: '0.000000' }), channel({ settled: null, spent: '0.100000' })])).toBeCloseTo(0.4)
  })
  it('counts no more than the reserve once a close is requested, as it cannot be raised then', () => {
    const over = channel({ spent: '0.254844', reserved: '0.250000', settled: '0.200000' })
    expect(pendingSpend([over])).toBeCloseTo(0.054844, 6)
    expect(pendingSpend([{ ...over, status: 'closing', closeRequestedAt: NOW }])).toBeCloseTo(0.05, 6)
  })
  it('does not show an amount as exact while the channel list is incomplete, not read or a reserve can still land', () => {
    const list = { unconfirmed: false, landing: false }
    expect([list, { ...list, unconfirmed: true }, { ...list, landing: true }, undefined].map((state) => formatFromChannels(1.2, state))).toEqual(['$1.20', 'About $1.20', 'About $1.20', 'About $1.20'])
  })
  it('sums what withdrawable channels return', () => {
    expect(withdrawableSummary([channel({ status: 'withdrawable' }), channel({})])).toEqual({ count: 1, amount: 1.8 })
  })
  it('says what a close returns, and that signed spend may still be settled', () => {
    expect(formatReturns(channel({ settled: '0.500000' }))).toBe('$1.50')
    expect(formatReturns(channel({}))).toBe('$1.50–$1.80')
    expect(formatReturns(channel({ spent: '2.000000', settled: '0.250000' }))).toBe('up to $1.75')
    // Under a cent: still not certain to come back.
    expect(formatReturns(channel({ reserved: '1.000000', spent: '1.000000', settled: '0.996000' }))).toBe('up to $0.004')
    // Settled past what the buyer's row had signed: never more than the chain holds.
    expect(formatReturns(channel({ settled: '0.800000' }))).toBe('$1.20')
    // Not read from the chain: what the buyer knows.
    expect(formatReturns(channel({ settled: null }))).toBe('$1.50')
  })
  it('promises no return from a contract that only the seller names, and keeps the amount where the contract is not known', () => {
    expect(formatReturns(channel({ contract: null }))).toBe('—')
    expect(formatReturns(channel({ contract: undefined }))).toBe('$1.50–$1.80')
  })
  it('flags a balance that sits entirely in channels', () => {
    expect(isEntireBalanceLocked({ available: '0.000000', reserved: '3.000000', walletUsdc: '0.000000' })).toBe(true)
    expect(isEntireBalanceLocked({ available: '0.000000', reserved: '3.000000', walletUsdc: '1.000000' })).toBe(false)
  })
  it('explains wallet USDC held back by the credit limit', () => {
    expect(walletUsdcMessage({ available: '9.000000', reserved: '1.000000', walletUsdc: '5.000000', creditLimit: '10.000000' })).toMatch(/credit limit/)
    expect(walletUsdcMessage({ available: '1.000000', reserved: '0.000000', walletUsdc: '5.000000', creditLimit: null })).toMatch(/automatically/)
  })
})

describe('cooperativeCloseError', () => {
  it('turns daemon errors into a next step', () => {
    expect(cooperativeCloseError('A channel close request is already in flight for 2060d7466034...')).toMatch(/Close on chain instead/)
    expect(cooperativeCloseError('Seller x did not answer the channel close request within 60000ms.')).toMatch(/does not need the seller/)
    expect(cooperativeCloseError('Something odd')).toMatch(/^Something odd .*close on chain/)
    // No on-chain step to point to.
    expect(cooperativeCloseError('Something odd', false)).toMatch(/an on-chain close cannot return the reserve/)
  })
})
