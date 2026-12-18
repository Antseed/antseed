import assert from 'node:assert/strict'
import test from 'node:test'
import type { VerificationV2Suite } from '@antseed/node/payments'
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
  // With the default delay of 0, the epoch that just ended is the newest one checked.
  assert.deepEqual(remainderEpochs({ current: 3n, first: 0n, delay: 0n }), [0n, 1n, 2n])
  assert.equal(remainderEpochs({ current: 100n, first: 0n, delay: 0n }).at(-1), 99n)
})

test('an epoch whose duty throws is refused alone: the epochs after it still run', async (t) => {
  t.mock.method(console, 'log', () => undefined)
  t.mock.method(console, 'warn', () => undefined)
  const claimable: bigint[] = []
  const suite = {
    provider: { getBlock: async () => ({ timestamp: 1_000 }) },
    registry: { currentEpoch: async () => 4n },
    rewards: {
      firstEpoch: async () => 0n,
      claimDelayEpochs: async () => 0,
      isClaimable: async (epoch: bigint) => { claimable.push(epoch); if (epoch === 1n) throw new Error('rpc down'); return false },
      epochRemainderSettled: async () => false,
    },
  } as unknown as VerificationV2Suite
  const results = await runDuties({ suite, signer: {} as never })
  assert.deepEqual(claimable, [0n, 1n, 2n, 3n])
  assert.deepEqual(results.map((result) => result.status), ['skipped', 'refused', 'skipped', 'skipped'])
  assert.match(results[1]!.reason, /^failed: rpc down/)
})

test('the remainder scan follows the rewards\' claim delay', async (t) => {
  t.mock.method(console, 'log', () => undefined)
  const asked: bigint[] = []
  // Rewards delay 8: epoch 100 - 9 = 91 is the newest claimable one, and it must be scanned.
  const suite = {
    provider: { getBlock: async () => ({ timestamp: 1_000 }) },
    registry: { currentEpoch: async () => 100n },
    rewards: {
      firstEpoch: async () => 0n,
      claimDelayEpochs: async () => 8,
      isClaimable: async (epoch: bigint) => epoch <= 91n,
      epochRemainderSettled: async (epoch: bigint) => { asked.push(epoch); return true },
    },
  } as unknown as VerificationV2Suite
  await runDuties({ suite, signer: {} as never })
  assert.equal(asked[0], 100n - 8n - REMAINDER_LOOKBACK_EPOCHS)
  assert.ok(asked.filter((epoch) => epoch <= 91n).length >= Number(REMAINDER_LOOKBACK_EPOCHS), 'the claimable epochs are scanned')
  assert.ok(asked.includes(91n))
})
