import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { canonicalHashBytes32, canonicalJsonStringify } from '@antseed/fingerprints'
import { publicationFile, type PreparedVerificationPublication } from '../ipfs-publication.js'
import { decryptEvidence, encryptEvidence, encryptedPublication, evidenceFileHash, packEvidence, unpackEvidence } from './evidence.js'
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

function publication(evidence: unknown): PreparedVerificationPublication {
  const files = [
    publicationFile('audits/model.json', Buffer.from(canonicalJsonStringify(evidence))),
    publicationFile('publication.json', Buffer.from(JSON.stringify({ evidencePath: 'audits/model.json' }))),
  ]
  return {
    version: 1, kind: 'antseed-verifier-ipfs-publication-package', runId: 'run', model: 'kimi-k3', evidenceHash: canonicalHashBytes32(evidence),
    packageName: 'package', files, fileCount: 2, totalBytes: files[0]!.size + files[1]!.size,
  }
}

test('packed evidence comes out as the publication it was, and only for the hash its auditor signed', () => {
  const original = publication({ results: [1] })
  assert.deepEqual(unpackEvidence(packEvidence(original), original.evidenceHash), original)
  // An audit may not be sent with evidence another hash was signed for.
  assert.throws(() => unpackEvidence(packEvidence(original), canonicalHashBytes32({ results: [2] })), /not the one the audit signed/)
})

test('the upload of encrypted evidence names no run, model or evidence hash', () => {
  const original = publication({ results: [1] })
  const { file, hash } = encryptEvidence(packEvidence(original))
  const upload = encryptedPublication(file, hash)
  const shown = JSON.stringify({ ...upload, files: upload.files.map(({ path }) => path) })
  for (const secret of [original.runId + '"', original.model, original.evidenceHash]) assert.ok(!shown.includes(secret), secret)
})
