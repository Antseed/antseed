import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { expect, it } from 'vitest'
import type { Channel } from '../api/types'
import { formatFromChannels, pendingSpend } from './channels'
import { channelsQuery } from './queries'

const channel = (extra: Partial<Channel>) => ({ status: 'active', reserved: '1.000000', spent: '1.000000', settled: '0.000000', closeRequestedAt: null, contract: '0xc0', ...extra }) as Channel

/** What the balance shows for these channels beside a wallet with this reserve, and when the list is asked for again. */
function shown(channels: Channel[], reserved?: string): [string, number | false] {
  const queryClient = new QueryClient()
  const options = channelsQuery('ws', false, reserved)
  queryClient.setQueryData(options.queryKey, { channels, unconfirmed: false, landing: false })
  const { data } = new QueryObserver(queryClient, { ...options, enabled: false }).getCurrentResult()
  const interval = options.refetchInterval as (query: unknown) => number | false
  return [formatFromChannels(pendingSpend(data!.channels), data), interval(queryClient.getQueryCache().find({ queryKey: options.queryKey }))]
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
  // A closed and an equal new channel leave the same total, so the list is read again beside any wallet. The table compares nothing.
  expect(shown([channel({})])).toEqual(['$1.00', false])
})
