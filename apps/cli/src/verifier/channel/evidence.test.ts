import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { decryptEvidence, encryptEvidence, evidenceFileHash } from './evidence.js'
import { EvidenceFileSchema } from './messages.js'

const evidence = randomBytes(100_000)

test('an evidence file opens with the key and hash from the post', () => {
  const { file, key, hash } = encryptEvidence(evidence)
  assert.doesNotThrow(() => EvidenceFileSchema.parse({ uri: 'ipfs://bafyexample', key, hash }))
  assert.equal(file.includes(evidence.subarray(0, 32)), false)
  assert.deepEqual(decryptEvidence(file, { key, hash }), evidence)
})

test('a changed evidence file or another key is refused', () => {
  const { file, key, hash } = encryptEvidence(evidence)
  const changed = Buffer.from(file)
  changed[500]! ^= 1
  assert.throws(() => decryptEvidence(changed, { key, hash }), /not the one the auditor posted/)
  assert.throws(() => decryptEvidence(changed, { key, hash: evidenceFileHash(changed) }))
  assert.throws(() => decryptEvidence(file, { key: encryptEvidence(evidence).key, hash }))
})
