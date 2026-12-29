import assert from 'node:assert/strict'
import test from 'node:test'
import { ZeroHash, getAddress, type AbstractSigner } from 'ethers'
import { TEE_LEVEL, type VerificationV2Suite } from '@antseed/node/payments'
import { NODE_ERROR } from '../own-agents.test-support.js'
import { submitTeeAttestation, type TeeLevelVerdictLike } from './tee.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const OWNER = getAddress('0x' + '9'.repeat(40))
const EVIDENCE = '0x' + 'ee'.repeat(32)
const DIGEST = '0x' + 'ab'.repeat(32)

interface Audit { owner: string; level: number; imageDigest: string }

/** The contract's error for a repeated report. */
const ALREADY_REPORTED = new Error('AlreadyReported')

/**
 * A TEE contract whose agents hold an unexpired attestation of `attested`; it counts what is simulated and sent. Of
 * `reports`, this payout's reports so far, only the last attestation and the last NONE stand.
 */
function fakeSuite(options: { attested?: string; attestedLevel?: number; validUntilEpoch?: bigint; canAct?: boolean; reports?: Audit[]; payout?: string; payoutOf?: (address: string, epoch: bigint) => string | undefined; epoch?: bigint; agentOwner?: () => Promise<string>; getCode?: (address: string) => Promise<string>; round?: () => bigint } = {}) {
  const reports = [...options.reports ?? []]
  const standing = (revoke: boolean) => reports.filter((report) => (report.level === TEE_LEVEL.NONE) === revoke).at(-1)
  const calls: { simulated: number; sent: number; owner?: string } = { simulated: 0, sent: 0 }
  const suite = {
    provider: { getCode: options.getCode ?? (async () => '0x') },
    agentOwner: options.agentOwner ?? (async () => OWNER),
    auditorRegistry: { payoutOfAt: async (address: string, epoch: bigint) => options.payoutOf?.(address, epoch) ?? (address === SELF ? options.payout ?? SELF : address), canActAt: async () => options.canAct ?? true },
    tee: {
      currentEpoch: async () => options.epoch ?? 9n,
      currentRound: async () => options.round?.() ?? 2n,
      latestAttestation: async () => ({
        owner: options.attested ?? OWNER, level: options.attestedLevel ?? TEE_LEVEL.NODE, auditedEpoch: 8n, validUntilEpoch: options.validUntilEpoch ?? 10n,
      }),
      simulateSubmit: async (_from: string, [audit]: Audit[]) => {
        const last = standing(audit!.level === TEE_LEVEL.NONE)
        if (last && last.level === audit!.level && last.imageDigest === audit!.imageDigest) throw ALREADY_REPORTED
        calls.simulated += 1
      },
      submitTeeAttestations: async (_signer: unknown, [audit]: Audit[]) => { calls.sent += 1; calls.owner = audit!.owner; reports.push(audit!); return { hash: '0x' + '01'.repeat(32) } },
      errorName: (error: unknown) => (error === ALREADY_REPORTED ? 'AlreadyReported' : null),
    },
  } as unknown as VerificationV2Suite
  return { suite, calls, reports }
}

const signer = { getAddress: async () => SELF } as unknown as AbstractSigner
/** What a result was observed for: the fake chain's agent, owner, epoch and round. */
const OBSERVED = { agentId: '7', owner: OWNER, epoch: '9', round: '2' }
type Result = Omit<TeeLevelVerdictLike, keyof typeof OBSERVED> & Partial<typeof OBSERVED>
const submitAsIs = (suite: VerificationV2Suite, verdict: unknown) => submitTeeAttestation({ suite, signer, agentId: 7n, verdict: verdict as TeeLevelVerdictLike, evidenceHash: EVIDENCE })
const submit = (suite: VerificationV2Suite, verdict: Result) => submitAsIs(suite, { ...OBSERVED, ...verdict })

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
  const absent: Result = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested; provider TDX not attested', inconclusive: false, upstreamAbsent: true }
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

test('a NODE while FULL_STACK is unexpired must say whether upstream evidence was absent; any other NODE need not', async () => {
  const node = { ...OBSERVED, level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const live = fakeSuite({ attestedLevel: TEE_LEVEL.FULL_STACK })
  for (const field of [{}, { upstreamAbsent: null }, { upstreamAbsent: 'true' }, { upstreamAbsent: 0 }]) {
    const result = await submitAsIs(live.suite, { ...node, ...field })
    assert.equal(result.status, 'refused', JSON.stringify(field))
    assert.match(result.reason, /upstreamAbsent/)
  }
  assert.deepEqual(live.calls, { simulated: 0, sent: 0 })
  for (const options of [{ attestedLevel: TEE_LEVEL.NODE }, { attestedLevel: TEE_LEVEL.FULL_STACK, validUntilEpoch: 9n }]) {
    assert.equal((await submitAsIs(fakeSuite(options).suite, node)).status, 'sent')
  }
})

test('a NONE that names an image digest is refused, never sent as a revocation', async () => {
  const { suite, calls } = fakeSuite()
  const none = { level: TEE_LEVEL.NONE, reason: 'TCB status not acceptable', inconclusive: false }
  for (const imageDigest of [DIGEST, ZeroHash, '']) {
    const result = await submit(suite, { ...none, imageDigest })
    assert.equal(result.status, 'refused', imageDigest)
    assert.match(result.reason, /NONE .*imageDigest/)
  }
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
  assert.equal((await submit(suite, { ...none, imageDigest: null })).status, 'sent')
})

test('a result whose inconclusive is not a boolean is refused, at any level', async () => {
  const { suite, calls } = fakeSuite()
  const malformed = { level: TEE_LEVEL.FULL_STACK, imageDigest: DIGEST, reason: 'attested', inconclusive: 'true' }
  assert.equal((await submitAsIs(suite, malformed)).status, 'refused')
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
})

test('a result with an invalid level, image digest or evidence hash is refused, not skipped', async () => {
  const { suite, calls } = fakeSuite()
  const node = { ...OBSERVED, level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  for (const [verdict, evidenceHash, why] of [
    [{ ...node, level: 3 }, EVIDENCE, /unknown TEE level 3/],
    [{ ...node, imageDigest: null }, EVIDENCE, /needs the approved image digest/],
    [{ ...node, imageDigest: `sha256:${'ab'.repeat(32)}` }, EVIDENCE, /needs the approved image digest/],
    [node, ZeroHash, /evidence hash must be/],
    [node, '0x12', /evidence hash must be/],
  ] as const) {
    const result = await submitTeeAttestation({ suite, signer, agentId: 7n, verdict, evidenceHash })
    assert.equal(result.status, 'refused', result.reason)
    assert.match(result.reason, why)
  }
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
})

const revocation: Result = { level: TEE_LEVEL.NONE, imageDigest: null, reason: 'TCB status not acceptable', inconclusive: false }

test('a level is never reported for an agent a contract owns, but its attestation can still be revoked', async () => {
  const asked: string[] = []
  const answering = (code: string) => async (address: string) => { asked.push(address); return code }
  const node: Result = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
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
  assert.equal((await submit(moved.suite, { ...revocation, owner: PREVIOUS })).status, 'sent')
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

test('nothing is sent without the module, the role or an attestation to revoke', async () => {
  const node = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const off = await submit({ ...fakeSuite().suite, tee: null } as unknown as VerificationV2Suite, node)
  assert.deepEqual([off.status, off.reason], ['skipped', 'no TEE attestation audits contract is configured'])
  for (const [options, verdict, status, why] of [
    [{ canAct: false }, node, 'skipped', /does not hold the TEE attestation role in epoch 9/],
    [{ validUntilEpoch: 9n }, revocation, 'skipped', /no unexpired attestation to revoke/],
    [{ attested: SELF }, { ...revocation, owner: SELF }, 'skipped', /owned by this auditor, its payout address or another key/],
  ] as const) {
    const { suite, calls } = fakeSuite(options)
    const result = await submit(suite, verdict)
    assert.equal(result.status, status, result.reason)
    assert.match(result.reason, why)
    assert.equal(calls.simulated, 0)
  }
})

test('a seller of another key with the auditor\'s payout address is its own: neither a level nor a revocation is sent', async () => {
  const PAYOUT = getAddress('0x' + '6'.repeat(40))
  const STRANGER = getAddress('0x' + '5'.repeat(40))
  const node: Result = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const samePayout = (owner: string) => (address: string) => ([SELF, owner].includes(address) ? PAYOUT : undefined)
  for (const [options, verdict] of [
    [{ payoutOf: samePayout(OWNER) }, node],
    [{ payoutOf: samePayout(OWNER) }, revocation],
    // The attestation's owner is the operator's and the agent's owner is not, and the other way round.
    [{ payoutOf: samePayout(STRANGER), attested: STRANGER }, { ...revocation, owner: STRANGER }],
    [{ payoutOf: samePayout(OWNER), attested: STRANGER }, { ...revocation, owner: STRANGER }],
  ] as const) {
    const { suite, calls } = fakeSuite(options)
    const result = await submit(suite, verdict)
    assert.equal(result.status, 'skipped', result.reason)
    assert.match(result.reason, /agent 7 is owned by this auditor, its payout address or another key with that payout address/)
    assert.deepEqual(calls, { simulated: 0, sent: 0 })
  }

  // A payout address set in epoch 9 counts from epoch 10.
  const payoutOf = (address: string, epoch: bigint) => (epoch >= 10n && [SELF, OWNER].includes(address) ? PAYOUT : undefined)
  for (const verdict of [node, revocation]) {
    assert.equal((await submit(fakeSuite({ payoutOf, validUntilEpoch: 11n }).suite, verdict)).status, 'sent')
    assert.equal((await submit(fakeSuite({ payoutOf, validUntilEpoch: 11n, epoch: 10n }).suite, { ...verdict, epoch: '10' })).status, 'skipped')
  }
})

test('an owner or its payout address that cannot be read is an error, never another operator\'s seller', async () => {
  const node: Result = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  for (const verdict of [node, revocation]) {
    for (const options of [
      { agentOwner: async () => { throw NODE_ERROR } },
      { payoutOf: (address: string) => { if (address === OWNER) throw NODE_ERROR; return undefined } },
    ]) {
      const { suite, calls } = fakeSuite(options)
      await assert.rejects(submit(suite, verdict), /missing revert data/)
      assert.deepEqual(calls, { simulated: 0, sent: 0 })
    }
  }
})

test('another level or image is reported again in the same round, only the same report is not, and a NONE stands beside it', async () => {
  const node: Result = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const full: Result = { ...node, level: TEE_LEVEL.FULL_STACK }
  const newImage: Result = { ...full, imageDigest: '0x' + 'cd'.repeat(32) }
  const { suite, reports } = fakeSuite()
  for (const verdict of [node, full, newImage, node, revocation]) {
    assert.equal((await submit(suite, verdict)).status, 'sent')
    const again = await submit(suite, verdict)
    assert.equal(again.status, 'already')
    assert.match(again.reason, /already reported agent 7 with the same result in round 2/)
  }
  assert.equal((await submit(suite, node)).status, 'already', 'the NONE did not replace the attestation')
  assert.deepEqual(reports.map((report) => report.level), [1, 2, 2, 1, 0])
})

test('a NODE only because the seller sent no upstream evidence does not replace this payout\'s own FULL_STACK report', async () => {
  const absent: Result = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false, upstreamAbsent: true }
  const full = { owner: OWNER, level: TEE_LEVEL.FULL_STACK, imageDigest: DIGEST }
  const own = fakeSuite({ reports: [full] })
  const waits = await submit(own.suite, absent)
  assert.equal(waits.status, 'skipped')
  assert.match(waits.reason, /reported agent 7 FULL_STACK .*nothing is reported yet/)
  assert.equal(own.calls.sent, 0)
  // Judged and failed evidence replaces it, and so does another image.
  assert.equal((await submit(own.suite, { ...absent, upstreamAbsent: false })).status, 'sent')
  assert.equal((await submit(fakeSuite({ reports: [{ ...full, imageDigest: '0x' + 'cd'.repeat(32) }] }).suite, absent)).status, 'sent')
  // When the chain cannot say what was reported, nothing is sent.
  const { suite, calls } = fakeSuite({ reports: [full] })
  Object.assign(suite.tee!, { simulateSubmit: async () => { throw NODE_ERROR } })
  await assert.rejects(submit(suite, absent), /missing revert data/)
  assert.equal(calls.sent, 0)
})

test('the zero image digest is refused', async () => {
  const node = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const zero = fakeSuite()
  const refused = await submit(zero.suite, { ...node, imageDigest: ZeroHash })
  assert.equal(refused.status, 'refused')
  assert.match(refused.reason, /zero image digest/)
  assert.deepEqual(zero.calls, { simulated: 0, sent: 0 })
})

test('a result recorded for another agent, owner, epoch or round is refused before anything is sent', async () => {
  const { suite, calls } = fakeSuite()
  const node = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  for (const verdict of [node, revocation]) {
    for (const [stale, why] of [
      [{ agentId: '8' }, /for agent 8, not agent 7/],
      [{ owner: '0x' + '5'.repeat(40) }, /owned by/],
      [{ epoch: 8 }, /observed in epoch 8; the current epoch is 9/],
      [{ round: 1 }, /observed in round 1; agent 7 is in round 2/],
      [{ owner: 'not-an-address' }, /malformed/],
      [{ round: '' }, /malformed/],
      [{ round: 1.5 }, /malformed/],
    ] as const) {
      const result = await submitAsIs(suite, { ...OBSERVED, ...verdict, ...stale })
      assert.equal(result.status, 'refused')
      assert.match(result.reason, why)
    }
  }
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
  // Matching metadata goes through, as numbers too.
  assert.equal((await submitAsIs(suite, { ...node, agentId: 7, owner: OWNER.toLowerCase(), epoch: 9, round: 2 })).status, 'sent')
})

test('a result that does not say what it was observed for is refused, and a complete NONE still revokes', async () => {
  const node = { level: TEE_LEVEL.NODE, imageDigest: DIGEST, reason: 'node attested', inconclusive: false }
  const { suite, calls } = fakeSuite()
  for (const verdict of [node, revocation]) {
    for (const field of ['agentId', 'owner', 'epoch', 'round'] as const) {
      for (const missing of [undefined, null]) {
        const result = await submitAsIs(suite, { ...OBSERVED, ...verdict, [field]: missing })
        assert.equal(result.status, 'refused')
        assert.match(result.reason, new RegExp(`does not say which ${field} `))
      }
    }
    const none = await submitAsIs(suite, verdict)
    assert.match(none.reason, /does not say which agentId, owner, epoch, round /)
  }
  assert.deepEqual(calls, { simulated: 0, sent: 0 })
  assert.equal((await submit(suite, revocation)).status, 'sent')
  assert.deepEqual(calls, { simulated: 1, sent: 1, owner: OWNER })
})
