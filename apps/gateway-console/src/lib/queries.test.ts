import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import type { Channel } from '../api/types'
import { formatFromChannels, pendingBaseUnits } from './channels'
import { channelsQuery } from './queries'

const channel = (extra: Partial<Channel>) => ({ status: 'active', reserved: '1.000000', spent: '1.000000', settled: '0.000000', closeRequestedAt: null, contract: '0xc0', ...extra }) as Channel

/** What the balance shows for these channels beside a wallet with this reserve, and when the list is asked for again. */
function shown(channels: Channel[], reserved?: string, list: { unconfirmed: boolean; landing: boolean; balance?: string } = { unconfirmed: false, landing: false }, stale = false, lastActivityAt?: number): [string, number | false] {
  const queryClient = new QueryClient()
  const options = channelsQuery('ws', false, reserved === undefined ? undefined : { available: '9.000000', reserved, stale, lastActivityAt })
  queryClient.setQueryData(options.queryKey, { channels, ...list })
  const { data } = new QueryObserver(queryClient, { ...options, enabled: false }).getCurrentResult()
  const interval = options.refetchInterval as (query: unknown) => number | false
  return [formatFromChannels(pendingBaseUnits(data!.channels), data), interval(queryClient.getQueryCache().find({ queryKey: options.queryKey }))]
}

it('shows spend as exact only while the channels add up to what the wallet has reserved', () => {
  expect(shown([channel({}), channel({ spent: '0.700000', settled: '0.700000' })], '1.300000')).toEqual(['$1.00', 30_000])
  // The seller settled: the deposits say so before the list does, or the other way round.
  expect(shown([channel({})], '0.000000')).toEqual(['About $1.00', 30_000])
  expect(shown([channel({ settled: '1.000000' })], '1.000000')).toEqual(['About $0.00', 30_000])
  // Something is reserved that no listed channel holds.
  expect(shown([], '1.000000')).toEqual(['About $0.00', 30_000])
  // What a seller's own contract holds is not in these deposits, and it cannot charge them.
  expect(shown([channel({ contract: null })], '0.000000')).toEqual(['$0.00', 30_000])
  // An older gateway that could not read the chain does not say so, but such a channel has no settled amount.
  expect(shown([channel({ settled: null, contract: undefined })], '0.000000')).toEqual(['About $1.00', 30_000])
  // The chain has not confirmed the whole list, or a reserve can still land.
  expect(shown([channel({})], '1.000000', { unconfirmed: true, landing: false })).toEqual(['About $1.00', 5_000])
  expect(shown([channel({})], '1.000000', { unconfirmed: false, landing: true })).toEqual(['About $1.00', 30_000])
  // A closed and an equal new channel leave the same total, so the list is read again beside any wallet. The table compares nothing.
  expect(shown([channel({})])[1]).toBe(false)
  expect(formatFromChannels(1_200_000n, undefined)).toBe('About $1.20')
})

it('does not show spend as exact beside a wallet read at another balance', () => {
  const list = { unconfirmed: false, landing: false }
  expect(shown([channel({})], '1.000000', { ...list, balance: '9000000 1000000' })[0]).toBe('$1.00')
  // A top-up took $1 from the available balance: as much is reserved as before, but the list does not show that $1 as settled.
  expect(shown([channel({})], '1.000000', { ...list, balance: '10000000 1000000' })[0]).toBe('About $1.00')
  // The same amounts, but the deposits changed in between.
  expect(shown([channel({})], '1.000000', { ...list, balance: '9000000 1000000 1700000016' }, false, 1_700_000_016)[0]).toBe('$1.00')
  expect(shown([channel({})], '1.000000', { ...list, balance: '9000000 1000000 1700000016' }, false, 1_700_000_000)[0]).toBe('About $1.00')
  // The gateway could not tell.
  expect(shown([channel({})], '1.000000', { ...list, balance: 'unknown' })[0]).toBe('About $1.00')
  // The wallet's own figures are old. The list is still asked for again.
  expect(shown([channel({})], '1.000000', { ...list, balance: '9000000 1000000' }, true)).toEqual(['About $1.00', 30_000])
})

it('does not show spend as exact when more is signed than the reserve of a closing channel holds', () => {
  // Signed $0.23, then $0.26: the seller cannot settle the last one, so it can take $0.03 and not the $0.05 left.
  const closing = { status: 'closing', closeRequestedAt: 1_700_000_000_000, reserved: '0.250000', settled: '0.200000' }
  expect(shown([channel({ ...closing, spent: '0.260000' })], '0.050000')).toEqual(['About $0.05', 30_000])
  expect(shown([channel({ ...closing, spent: '0.230000' })], '0.050000')).toEqual(['$0.03', 30_000])
})
