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
    requests: [
      { kind: 'kbf', modelHash: randomHash(), agentId: '12', serviceHash: randomHash(), checks: 1, askedAt: 13 },
      { kind: 'tee', agentId: '12', owner: other, round: 3, askedAt: 14 },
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

test('every state takes the same number of bytes', () => {
  const large = state({ audits: Array.from({ length: 40 }, (_, index) => kbfAudit(auditor, index, 100)) })
  for (const value of [state(), fullState(), large]) assert.equal(encodeState(value).bytes.length, STATE_BYTES)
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
  const read = decodeState(bytes, auditor, EPOCH)
  assert.deepEqual([read.working, read.requests, read.answers], [small.working, small.requests, small.answers])
  assert.ok(read.audits.length > 0 && read.audits.length < 30)
  assert.equal(dropped, 30 - read.audits.length)
  assert.deepEqual(read.audits, [...audits].reverse().slice(0, read.audits.length))
})

test('without audits to drop, the newest requests go next, then answers, then working models', () => {
  const requests = Array.from({ length: 256 }, (_, askedAt) => (
    { kind: 'kbf' as const, modelHash: randomHash(), agentId: '1', serviceHash: randomHash(), checks: 1, askedAt }))
  const answers = Array.from({ length: 256 }, (_, answeredAt) => (
    { kind: 'kbf' as const, modelHash: randomHash(), agentId: '1', serviceHash: randomHash(), to: other, verdict: 2, checks: 1, answeredAt }))
  const working = Array.from({ length: 64 }, randomHash)
  const read = decodeState(encodeState(state({ audits: [kbfAudit(auditor, 1)], requests, answers, working })).bytes, auditor, EPOCH)
  assert.equal(read.audits.length, 0)
  assert.ok(read.requests.length > 0 && read.requests.length < 256)
  assert.deepEqual(read.requests, requests.slice(0, read.requests.length))
  assert.equal(read.answers.length, 256)
  assert.equal(read.working.length, 64)
})

test('no amount of entries makes encoding throw', () => {
  const huge = state({
    working: Array.from({ length: 5_000 }, randomHash),
    audits: Array.from({ length: 200 }, (_, index) => kbfAudit(auditor, index, 256)),
    requests: Array.from({ length: 5_000 }, (_, askedAt) => ({ kind: 'tee' as const, agentId: '9'.repeat(78), owner: other, round: 1, askedAt })),
  })
  const { bytes, dropped } = encodeState(huge)
  const read = decodeState(bytes, auditor, EPOCH)
  assert.equal(dropped, 10_200 - read.working.length - read.audits.length - read.requests.length)
})
