import assert from 'node:assert/strict'
import test from 'node:test'
import { ZeroHash, getAddress, type AbstractSigner } from 'ethers'
import { TEE_LEVEL, type VerificationV2Suite } from '@antseed/node/payments'
import { submitTeeAttestation, type TeeLevelVerdictLike } from './tee.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const OWNER = getAddress('0x' + '9'.repeat(40))
const EVIDENCE = '0x' + 'ee'.repeat(32)
const DIGEST = '0x' + 'ab'.repeat(32)

/** A TEE contract whose agents hold an unexpired attestation of `attested`; it counts what is simulated and sent. */
function fakeSuite(options: { attested?: string; attestedLevel?: number; validUntilEpoch?: bigint; canAct?: boolean; reported?: boolean; payout?: string; getCode?: (address: string) => Promise<string> } = {}) {
  const asked: string[] = []
  const calls: { simulated: number; sent: number; owner?: string } = { simulated: 0, sent: 0 }
  const suite = {
    provider: { getCode: options.getCode ?? (async () => '0x') },
    agentOwner: async () => OWNER,
    auditorRegistry: { payoutOfAt: async () => options.payout ?? SELF, canActAt: async () => options.canAct ?? true },
    tee: {
      currentEpoch: async () => 9n,
      currentRound: async () => 2n,
      latestAttestation: async () => ({
        owner: options.attested ?? OWNER, level: options.attestedLevel ?? TEE_LEVEL.NODE, auditedEpoch: 8n, validUntilEpoch: options.validUntilEpoch ?? 10n,
      }),
      hasReported: async (_agentId: bigint, _revoke: boolean, reporter: string) => { asked.push(reporter); return options.reported ?? false },
      simulateAttestation: async () => { calls.simulated += 1 },
      submitTeeAttestation: async (_signer: unknown, input: { expectedOwner: string }) => { calls.sent += 1; calls.owner = input.expectedOwner; return { hash: '0x' + '01'.repeat(32) } },
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite
  return { suite, calls, asked }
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
  assert.deepEqual(calls, { simulated: 1, sent: 1, owner: OWNER })
})

test('a NODE only because the seller sent no upstream evidence waits while its FULL_STACK is unexpired', async () => {
  const absent: TeeLevelVerdictLike = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested; provider TDX not attested', inconclusive: false, upstreamAbsent: true }
  const live = fakeSuite({ attestedLevel: TEE_LEVEL.FULL_STACK })
  const waits = await submit(live.suite, absent)
  assert.equal(waits.status, 'skipped')
  assert.match(waits.reason, /nothing is reported yet/)
  assert.equal(live.calls.sent, 0)
  // Upstream evidence that was judged and failed is a NODE vote at once.
  assert.equal((await submit(live.suite, { ...absent, upstreamAbsent: false })).status, 'sent')
  // So is a missing one once no FULL_STACK of this owner is live.
  for (const options of [
    { attestedLevel: TEE_LEVEL.NODE },
    { attestedLevel: TEE_LEVEL.FULL_STACK, validUntilEpoch: 9n },
    { attestedLevel: TEE_LEVEL.FULL_STACK, attested: getAddress('0x' + '6'.repeat(40)) },
  ]) assert.equal((await submit(fakeSuite(options).suite, absent)).status, 'sent')
})

test('a result whose inconclusive is not a boolean is refused, at any level', async () => {
  const { suite, calls } = fakeSuite()
  const malformed = { level: TEE_LEVEL.FULL_STACK, imageDigest: DIGEST, reason: 'attested', inconclusive: 'true' } as unknown as TeeLevelVerdictLike
  assert.equal((await submit(suite, malformed)).status, 'refused')
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
})

const revocation: TeeLevelVerdictLike = { level: TEE_LEVEL.NONE, imageDigest: null, reason: 'TCB status not acceptable', inconclusive: false }

test('a level is never reported for an agent a contract owns, but its attestation can still be revoked', async () => {
  const asked: string[] = []
  const answering = (code: string) => async (address: string) => { asked.push(address); return code }
  const node: TeeLevelVerdictLike = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const delegation = `0xef0100${'5'.repeat(40)}`
  for (const code of ['0x6080604052', `${delegation}00`, delegation.slice(0, -2), `0xef0101${'5'.repeat(40)}`]) {
    for (const verdict of [node, { ...node, level: TEE_LEVEL.FULL_STACK }]) {
      const { suite, calls } = fakeSuite({ getCode: answering(code) })
      const result = await submit(suite, verdict)
      assert.equal(result.status, 'refused', code)
      assert.match(result.reason, /agent 7 is owned by a contract/)
      assert.deepEqual(calls, { simulated: 0, sent: 0 })
    }
    assert.equal((await submit(fakeSuite({ getCode: answering(code) }).suite, revocation)).status, 'sent', code)
  }
  assert.deepEqual([...new Set(asked)], [OWNER])
  // A wallet with an EIP-7702 delegation has code too, and is still a wallet.
  assert.equal((await submit(fakeSuite({ getCode: answering(delegation) }).suite, node)).status, 'sent')
})

test('an owner whose code cannot be read is an error, never a skip, and does not hold up a revocation', async () => {
  const getCode = async () => { throw new Error('429 Too Many Requests') }
  const { suite, calls } = fakeSuite({ getCode })
  await assert.rejects(submit(suite, { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }), /429 Too Many Requests/)
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
  assert.equal((await submit(fakeSuite({ getCode }).suite, revocation)).status, 'sent')
})

test('a revocation targets the owner the unexpired attestation was confirmed for, after the agent moved wallets too', async () => {
  const PREVIOUS = getAddress('0x' + '6'.repeat(40))
  const moved = fakeSuite({ attested: PREVIOUS })
  assert.equal((await submit(moved.suite, revocation)).status, 'sent')
  assert.equal(moved.calls.owner, PREVIOUS)
  // A check of the new owner's node says nothing about the previous owner's attestation.
  const unrelated = fakeSuite({ attested: PREVIOUS })
  const skipped = await submit(unrelated.suite, { ...revocation, owner: OWNER })
  assert.equal(skipped.status, 'skipped')
  assert.match(skipped.reason, /its previous owner's/)
  assert.equal(unrelated.calls.sent, 0)
  // An attestation itself is always for the current owner.
  const attest = fakeSuite({ attested: PREVIOUS })
  assert.equal((await submit(attest.suite, { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested' })).status, 'sent')
  assert.equal(attest.calls.owner, OWNER)
})

test('nothing is sent without the module, the role, an attestation to revoke, or twice for one payout', async () => {
  const node = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const off = await submit({ ...fakeSuite().suite, tee: null } as unknown as VerificationV2Suite, node)
  assert.deepEqual([off.status, off.reason], ['skipped', 'no TEE attestation audits contract is configured'])
  for (const [options, verdict, status, why] of [
    [{ canAct: false }, node, 'skipped', /does not hold the TEE attestation role in epoch 9/],
    [{ validUntilEpoch: 9n }, revocation, 'skipped', /no unexpired attestation to revoke/],
    [{ attested: SELF }, revocation, 'skipped', /owned by this auditor or its payout/],
    [{ reported: true }, node, 'already', /already reported agent 7 in round 2/],
  ] as const) {
    const { suite, calls } = fakeSuite(options)
    const result = await submit(suite, verdict)
    assert.equal(result.status, status, result.reason)
    assert.match(result.reason, why)
    assert.equal(calls.simulated, 0)
  }
})

test('a report counts for the auditor\'s payout address, and the zero image digest is refused', async () => {
  const node = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const payout = '0x' + '6'.repeat(40)
  const paidOut = fakeSuite({ payout })
  assert.equal((await submit(paidOut.suite, node)).status, 'sent')
  assert.deepEqual(paidOut.asked, [payout])
  const zero = fakeSuite()
  const refused = await submit(zero.suite, { ...node, imageDigest: ZeroHash })
  assert.equal(refused.status, 'refused')
  assert.match(refused.reason, /zero image digest/)
  assert.deepEqual(zero.calls, { simulated: 0, sent: 0 })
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
