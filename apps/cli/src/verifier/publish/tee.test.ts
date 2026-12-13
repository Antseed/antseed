import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress, type AbstractSigner } from 'ethers'
import { TEE_LEVEL, type VerificationV2Suite } from '@antseed/node/payments'
import { submitTeeAttestation, type TeeLevelVerdictLike } from './tee.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const OWNER = getAddress('0x' + '9'.repeat(40))
const EVIDENCE = '0x' + 'ee'.repeat(32)
const DIGEST = '0x' + 'ab'.repeat(32)

/** A TEE contract with a live attestation for every agent; it counts what is simulated and sent. */
function fakeSuite() {
  const calls = { simulated: 0, sent: 0 }
  const suite = {
    agentOwner: async () => OWNER,
    auditorRegistry: { payoutOfAt: async () => SELF, canActAt: async () => true },
    tee: {
      currentEpoch: async () => 9n,
      currentRound: async () => 2n,
      latestAttestation: async () => ({}),
      isTeeVerified: async () => true,
      hasReported: async () => false,
      simulateAttestation: async () => { calls.simulated += 1 },
      submitTeeAttestation: async () => { calls.sent += 1; return { hash: '0x' + '01'.repeat(32) } },
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite
  return { suite, calls }
}

const signer = { getAddress: async () => SELF } as unknown as AbstractSigner
const submit = (suite: VerificationV2Suite, verdict: TeeLevelVerdictLike) => submitTeeAttestation({ suite, signer, agentId: 7n, verdict, evidenceHash: EVIDENCE })

test('an inconclusive TEE check (the seller unreachable) submits nothing, never a NONE revocation vote', async () => {
  const { suite, calls } = fakeSuite()
  const unreachable = await submit(suite, { level: TEE_LEVEL.NONE, imageDigest: null, reason: 'attestation request failed: connect ECONNREFUSED', inconclusive: true })
  assert.equal(unreachable.status, 'skipped')
  assert.match(unreachable.reason, /inconclusive/)
  // A NONE from a result that does not say it judged a quote (an older result file) is not a vote either.
  const unknown = await submit(suite, { level: TEE_LEVEL.NONE, imageDigest: null, reason: 'TCB status not acceptable' })
  assert.equal(unknown.status, 'skipped')
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
  // A judged quote that failed is a revocation vote.
  const failed = await submit(suite, { level: TEE_LEVEL.NONE, imageDigest: null, reason: 'TCB status not acceptable', inconclusive: false })
  assert.equal(failed.status, 'sent')
  assert.deepEqual(calls, { simulated: 1, sent: 1 })
})

test('a result recorded for another agent, owner or epoch is refused before anything is sent', async () => {
  const { suite, calls } = fakeSuite()
  const node = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  for (const [stale, why] of [
    [{ agentId: '8' }, /for agent 8, not agent 7/],
    [{ owner: '0x' + '5'.repeat(40) }, /owned by/],
    [{ epoch: 8 }, /observed in epoch 8; the current epoch is 9/],
    [{ owner: 'not-an-address' }, /malformed/],
  ] as const) {
    const result = await submit(suite, { ...node, ...stale })
    assert.equal(result.status, 'refused')
    assert.match(result.reason, why)
  }
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
  // Matching metadata goes through.
  const matching = await submit(suite, { ...node, agentId: '7', owner: OWNER.toLowerCase(), epoch: '9' })
  assert.equal(matching.status, 'sent')
})
