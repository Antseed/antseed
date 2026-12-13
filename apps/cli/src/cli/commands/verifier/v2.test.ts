import assert from 'node:assert/strict'
import test from 'node:test'
import type { VerificationV2Suite } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { REMAINDER_LOOKBACK_EPOCHS, remainderEpochs, runDuties } from './v2.js'

test('the remainder duty looks back at most the claim delay plus the lookback, never before the first epoch', () => {
  assert.deepEqual(remainderEpochs({ current: 3n, first: 0n, delay: 1n }), [0n, 1n, 2n])
  assert.deepEqual(remainderEpochs({ current: 3n, first: 2n, delay: 1n }), [2n])
  const late = remainderEpochs({ current: 1_000n, first: 0n, delay: 2n })
  // A long-running network checks a bounded set, not every epoch since the rewards started.
  assert.equal(late.length, Number(2n + REMAINDER_LOOKBACK_EPOCHS))
  assert.equal(late[0], 1_000n - 2n - REMAINDER_LOOKBACK_EPOCHS)
  assert.equal(late.at(-1), 999n)
  assert.deepEqual(remainderEpochs({ current: 0n, first: 0n, delay: 0n }), [])
})

test('a duty that throws is refused alone: the duties after it still run', async (t) => {
  t.mock.method(console, 'log', () => undefined)
  const claimable: bigint[] = []
  const suite = {
    provider: { getBlock: async () => ({ timestamp: 1_000 }) },
    registry: { currentEpoch: async () => 4n, claimDelayEpochs: async () => 1 },
    // The boundary duty reads the boundaries contract: missing here, so it throws.
    rewards: {
      firstEpoch: async () => 0n,
      claimDelayEpochs: async () => 1,
      isClaimable: async (epoch: bigint) => { claimable.push(epoch); return false },
      epochRemainderSettled: async () => true,
    },
  } as unknown as VerificationV2Suite
  // No payments.crypto: the captive duty cannot build its usage reader, so it throws too.
  const results = await runDuties({ config: {} as AntseedConfig, suite, signer: {} as never })
  assert.equal(results.length, 2)
  assert.ok(results.every((result) => result.status === 'refused' && result.reason.startsWith('failed:')))
  assert.deepEqual(claimable, [0n, 1n, 2n, 3n])
})

test('the remainder scan follows the rewards\' claim delay, not the registry\'s', async (t) => {
  t.mock.method(console, 'log', () => undefined)
  const asked: bigint[] = []
  // Registry delay 0, rewards delay 8: epoch 100 - 9 = 91 is the newest claimable one, and it must be scanned.
  const suite = {
    provider: { getBlock: async () => ({ timestamp: 1_000 }) },
    registry: { currentEpoch: async () => 100n, claimDelayEpochs: async () => 0 },
    rewards: {
      firstEpoch: async () => 0n,
      claimDelayEpochs: async () => 8,
      isClaimable: async (epoch: bigint) => { asked.push(epoch); return epoch <= 91n },
      epochRemainderSettled: async () => true,
    },
  } as unknown as VerificationV2Suite
  await runDuties({ config: {} as AntseedConfig, suite, signer: {} as never })
  assert.equal(asked[0], 100n - 8n - REMAINDER_LOOKBACK_EPOCHS)
  assert.ok(asked.filter((epoch) => epoch <= 91n).length >= Number(REMAINDER_LOOKBACK_EPOCHS), 'the claimable epochs are scanned')
  assert.ok(asked.includes(91n))
})
