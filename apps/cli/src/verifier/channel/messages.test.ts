import assert from 'node:assert/strict'
import test from 'node:test'
import { Wallet } from 'ethers'
import { decodeState, encodeState, parseState, STATE_BYTES, STATE_LIMITS, type AuditorState, type SignedAudit } from './messages.js'
import { EPOCH, kbfAudit, randomHash, state } from './state.test-support.js'

const auditor = Wallet.createRandom().address
const other = Wallet.createRandom().address

function fullState(): AuditorState {
  const kbf = kbfAudit(auditor, 10)
  const { signature, evidenceHash } = kbf
  const evidence = { uri: 'ipfs://bafyexample/evidence.bin', key: randomHash(), hash: randomHash() }
  return {
    progressAt: 100,
    working: [randomHash()],
    audits: [
      { ...kbf, evidence },
      {
        kind: 'billing', auditor, epoch: EPOCH, modelHash: randomHash(), evidenceHash, signature, finishedAt: 11,
        serviceResults: [{ agentId: '12', serviceHash: randomHash(), verdict: 2, faultFlags: 5 }],
      },
      {
        kind: 'tee', auditor, epoch: EPOCH, round: 3, agentId: '12', owner: other, level: 0,
        imageDigest: `0x${'0'.repeat(64)}`, evidenceHash, signature, finishedAt: 12,
      },
    ],
    confirming: [
      { kind: 'kbf', modelHash: randomHash(), agentId: '12', serviceHash: randomHash(), since: 13 },
      { kind: 'tee', agentId: '12', owner: other, round: 3, since: 14 },
    ],
    answers: [
      { kind: 'billing', modelHash: randomHash(), agentId: '12', serviceHash: randomHash(), to: other, verdict: 1, checks: 0, answeredAt: 15 },
      { kind: 'tee', agentId: '12', owner: other, round: 3, to: other, level: 2, answeredAt: 16 },
    ],
  }
}

test('a state with every kind of entry reads back as it was written', () => {
  const written = fullState()
  const { bytes, dropped } = encodeState(written)
  assert.equal(dropped, 0)
  assert.deepEqual(decodeState(bytes, auditor, EPOCH), written)
})

test('strict parsing refuses unknown fields, wrong values and lists that are too long', () => {
  const audit = kbfAudit(auditor, 1) as Extract<SignedAudit, { kind: 'kbf' }>
  const row = audit.serviceResults[0]!
  const bad: unknown[] = [
    null,
    { ...state(), extra: 1 },
    { ...state(), progressAt: -1 },
    { ...state(), working: ['kimi-k3'] },
    { ...state(), working: Array.from({ length: STATE_LIMITS.working + 1 }, randomHash) },
    { ...state(), audits: [{ ...audit, kind: 'other' }] },
    { ...state(), audits: [{ ...audit, signature: '0x12' }] },
    { ...state(), audits: [{ ...audit, serviceResults: [] }] },
    { ...state(), audits: [{ ...audit, serviceResults: Array.from({ length: 257 }, () => row) }] },
    { ...state(), audits: [{ ...audit, serviceResults: [{ ...row, verdict: 0 }] }] },
    { ...state(), audits: [{ ...audit, serviceResults: [{ ...row, checks: 65_536 }] }] },
    { ...state(), audits: [{ ...audit, serviceResults: [{ ...row, agentId: 1 }] }] },
    { ...state(), audits: [{ ...audit, evidence: { uri: 'http://127.0.0.1/', key: randomHash(), hash: randomHash() } }] },
  ]
  for (const value of bad) assert.throws(() => parseState(value, auditor, EPOCH), JSON.stringify(value)?.slice(0, 200))
  assert.doesNotThrow(() => parseState({ ...state(), audits: [audit] }, auditor, EPOCH))
})

test('a state with an audit of another auditor or epoch is refused', () => {
  const value = state({ audits: [kbfAudit(auditor, 1)] })
  assert.throws(() => parseState(value, other, EPOCH), /another auditor or epoch/)
  assert.throws(() => parseState(value, auditor, EPOCH + 1), /another auditor or epoch/)
})

test('an oversize state loses its newest audits first and keeps everything small', () => {
  const small = fullState()
  const audits = Array.from({ length: 30 }, (_, index) => kbfAudit(auditor, 1_000 - index, 100))
  const { bytes, dropped } = encodeState({ ...small, audits })
  assert.ok(bytes.length <= STATE_BYTES)
  const read = decodeState(bytes, auditor, EPOCH)
  assert.deepEqual([read.working, read.confirming, read.answers], [small.working, small.confirming, small.answers])
  assert.ok(read.audits.length > 0 && read.audits.length < 30)
  assert.equal(dropped, 30 - read.audits.length)
  assert.deepEqual(read.audits, [...audits].reverse().slice(0, read.audits.length))
})

test('without audits to drop, the confirmations taken on last go next, then answers, then working models', () => {
  const confirming = Array.from({ length: 256 }, (_, since) => (
    { kind: 'kbf' as const, modelHash: randomHash(), agentId: '1', serviceHash: randomHash(), since }))
  const answers = Array.from({ length: 256 }, (_, answeredAt) => (
    { kind: 'kbf' as const, modelHash: randomHash(), agentId: '1', serviceHash: randomHash(), to: other, verdict: 2, checks: 1, answeredAt }))
  const working = Array.from({ length: 64 }, randomHash)
  const read = decodeState(encodeState(state({ audits: [kbfAudit(auditor, 1)], confirming, answers, working })).bytes, auditor, EPOCH)
  assert.equal(read.audits.length, 0)
  assert.ok(read.confirming.length > 0 && read.confirming.length < 256)
  assert.deepEqual(read.confirming, confirming.slice(0, read.confirming.length))
  assert.equal(read.answers.length, 256)
  assert.equal(read.working.length, 64)
})

test('no amount of entries makes encoding throw', () => {
  const huge = state({
    working: Array.from({ length: 5_000 }, randomHash),
    audits: Array.from({ length: 200 }, (_, index) => kbfAudit(auditor, index, 256)),
    confirming: Array.from({ length: 5_000 }, (_, since) => ({ kind: 'tee' as const, agentId: '9'.repeat(78), owner: other, round: 1, since })),
  })
  const { bytes, dropped } = encodeState(huge)
  const read = decodeState(bytes, auditor, EPOCH)
  assert.equal(dropped, 10_200 - read.working.length - read.audits.length - read.confirming.length)
})
