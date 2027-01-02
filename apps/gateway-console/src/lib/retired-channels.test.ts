import { describe, expect, it } from 'vitest'
import { applyChannelChainState, mapChannels } from '../../../cli/src/gateway/console-api/handlers/wallet-mapping.ts'
import { pendingSpend as keyPendingSpend } from '../../../cli/src/gateway/key-wallet.ts'
import { channelAction, isOpenChannel, pendingSpend, unspent } from './channels'

const NOW = 1_700_000_000
const held = { status: 1, deposit: 1_000_000n, settled: 100_000n, closeRequestedAt: 0n }
const body = { channels: [{ channelId: 'c1', peerId: 'p1', status: 'ghost', cumulativeSigned: '300000', cooperativeCloseSupported: true }] }
const listed = (state: typeof held) => mapChannels(body).map((channel) => applyChannelChainState(channel, state, NOW))[0]!

describe('a channel the buyer retired (#1463)', () => {
  it('is open and can be closed on chain, then withdrawn, while the chain holds its reserve', () => {
    const channel = listed(held)
    expect([isOpenChannel(channel), channelAction(channel, false), unspent(channel)]).toEqual([true, 'on-chain', 0.7])
    expect(channelAction(listed({ ...held, closeRequestedAt: BigInt(NOW - 60) }), false)).toBe('none')
    expect(channelAction(listed({ ...held, closeRequestedAt: BigInt(NOW - 900) }), false)).toBe('withdraw')
  })

  it('takes the same signed spend off the balance here and for a key', () => {
    for (const [state, pending] of [
      [held, 200_000],
      [{ ...held, closeRequestedAt: BigInt(NOW - 60) }, 200_000],
      [{ ...held, settled: 300_000n }, 0],
      [{ ...held, deposit: 200_000n, settled: 200_000n }, 0],
      [{ ...held, status: 0 }, 0],
      [{ ...held, status: 2 }, 0],
    ] as const) {
      expect([Number(keyPendingSpend(body, new Map([['c1', state]]))), Math.round(pendingSpend([listed(state)]) * 1e6)]).toEqual([pending, pending])
    }
  })
})
