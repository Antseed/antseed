import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress, type AbstractSigner } from 'ethers'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { recordEpochBoundary } from './boundaries.js'

const SELF = getAddress('0x' + '1'.repeat(40))

function fakeSuite(input: { firstBlock: number; head: number }) {
  const sent: string[] = []
  const suite = {
    registry: { currentEpoch: async () => 3n, epochStartTime: async (epoch: bigint) => 1_000n * epoch },
    auditorRegistry: { rosterAt: async () => [SELF], canActAt: async () => true },
    boundaries: {
      epochStartBlock: async () => 0n,
      buildBoundaryProof: async (epoch: bigint) => ({ epoch, blockNumber: input.firstBlock, firstHeader: '0x01', previousHeader: '0x02' }),
      latestBlockNumber: async () => BigInt(input.head),
      simulate: async () => { sent.push('simulate') },
      errorName: () => null,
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
