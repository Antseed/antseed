import { describe, expect, it } from 'vitest'
import { mapChannels } from '../../../cli/src/gateway/console-api/handlers/wallet-mapping.ts'
import { pendingSpend } from '../../../cli/src/gateway/key-wallet.ts'
import { pendingBaseUnits } from './channels'

describe('the balance of a key and the console', () => {
  it('take the same signed spend off a wallet, also on the channels the buyer retired', () => {
    const contract = '0x00000000000000000000000000000000000000c1'
    const open = { status: 1, deposit: 1_000_000n, settled: 100_000n, closeRequestedAt: 0n, contract }
    const cases = [
      ['active', '500000', open, 400_000n],
      ['active', '500000', undefined, 500_000n],
      ['active', '1500000', { ...open, closeRequestedAt: 900n }, 900_000n],
      ['active', '500000', { ...open, status: 2 }, 0n],
      ['active', '500000', { ...open, status: 0, blockTime: 1_000 }, 500_000n],
      ['active', '500000', { ...open, status: 0, blockTime: 1_001 }, 0n],
      ['active', '500000', { ...open, contract: null, missed: { contract, blockTime: 1_001 } }, 0n],
      ['ghost', '300000', open, 200_000n],
      ['ghost', '300000', undefined, 0n],
      ['settled', '1200000', { ...open, settled: 1_000_000n }, 0n],
      ['ghost', '300000', { ...open, contract: null }, 0n],
    ] as const
    for (const [status, cumulativeSigned, state, pending] of cases) {
      const body = { channels: [{ channelId: 'c1', status, cumulativeSigned, deadline: 1_000 }] }
      const states = new Map(state ? [['c1', state]] : [])
      expect([pendingSpend(body, states), pendingBaseUnits(mapChannels(body, states, 1_000))], `${status} ${cumulativeSigned}`).toEqual([pending, pending])
    }
  })
})
