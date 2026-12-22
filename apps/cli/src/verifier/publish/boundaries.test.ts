import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress, type AbstractSigner } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { BOUNDARY_WINDOW_SECONDS } from './duty.js'
import { recordEpochBoundary } from './boundaries.js'

const SELF = getAddress('0x' + '1'.repeat(40))

function fakeSuite(input: { firstBlock: number; head: number; recorded?: bigint; refuse?: boolean }) {
  const sent: string[] = []
  const suite = {
    registry: { currentEpoch: async () => 3n, epochStartTime: async (epoch: bigint) => 1_000n * epoch },
    auditorRegistry: { auditorsAt: async () => [SELF], canActAt: async () => true },
    boundaries: {
      epochStartBlock: async () => input.recorded ?? 0n,
      buildBoundaryProof: async (epoch: bigint) => ({ epoch, blockNumber: input.firstBlock, firstHeader: '0x01', previousHeader: '0x02' }),
      latestBlockNumber: async () => BigInt(input.head),
      simulate: async () => { sent.push('simulate'); if (input.refuse) throw new Error('no') },
      errorName: () => (input.refuse ? 'NonCanonicalBlock' : null),
      recordEpochStartBlock: async () => { sent.push('record'); return { hash: '0x' + 'aa'.repeat(32) } },
    },
  } as unknown as VerificationV2Suite
  return { suite, sent }
}

const signer = { getAddress: async () => SELF } as unknown as AbstractSigner

test('an epoch whose first block is the chain head waits for the next block: blockhash() of the head is zero', async () => {
  const head = fakeSuite({ firstBlock: 120, head: 120 })
  const waiting = await recordEpochBoundary({ suite: head.suite, signer, now: 3_000, force: true })
  assert.equal(waiting.status, 'skipped')
  assert.match(waiting.reason, /is the chain head/)
  assert.deepEqual(head.sent, [])
  const mined = fakeSuite({ firstBlock: 120, head: 121 })
  const recorded = await recordEpochBoundary({ suite: mined.suite, signer, now: 3_000, force: true })
  assert.equal(recorded.status, 'sent')
  assert.deepEqual(mined.sent, ['simulate', 'record'])
})

test('a turn that ended while the proof was built sends nothing', async (t) => {
  const { suite, sent } = fakeSuite({ firstBlock: 120, head: 121 })
  let elapsedMs = 0
  t.mock.method(performance, 'now', () => elapsedMs)
  const build = suite.boundaries!.buildBoundaryProof.bind(suite.boundaries)
  suite.boundaries!.buildBoundaryProof = async (...args) => { elapsedMs = 10_000; return build(...args) }
  const outcome = await recordEpochBoundary({ suite, signer, now: 3_000 + BOUNDARY_WINDOW_SECONDS - 5 })
  assert.deepEqual([outcome.status, sent], ['not-on-duty', []])
})

test('without the boundaries contract there is nothing to record, whoever asks', async () => {
  const { suite } = fakeSuite({ firstBlock: 120, head: 121 })
  const skipped = await recordEpochBoundary({ suite: { ...suite, boundaries: null } as unknown as VerificationV2Suite, signer, now: 3_000, force: true })
  assert.deepEqual([skipped.epoch, skipped.status], [3n, 'skipped'])
  assert.match(skipped.reason, /not configured/)
})

test('a recorded boundary, a closed window and a proof the contract refuses send nothing', async () => {
  const recorded = fakeSuite({ firstBlock: 120, head: 121, recorded: 120n })
  assert.equal((await recordEpochBoundary({ suite: recorded.suite, signer, now: 3_000 })).status, 'already')
  const late = fakeSuite({ firstBlock: 120, head: 121 })
  assert.equal((await recordEpochBoundary({ suite: late.suite, signer, now: 3_000 + 27 * 60 })).status, 'not-on-duty')
  const refused = fakeSuite({ firstBlock: 120, head: 121, refuse: true })
  const outcome = await recordEpochBoundary({ suite: refused.suite, signer, now: 3_000 })
  assert.equal(outcome.status, 'refused')
  assert.match(outcome.reason, /NonCanonicalBlock/)
  assert.deepEqual([recorded.sent, late.sent, refused.sent], [[], [], ['simulate']])
})
