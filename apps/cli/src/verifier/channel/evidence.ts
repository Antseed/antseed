import { createHash, randomBytes } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { z } from 'zod'
import { publicationFile, type PreparedVerificationPublication } from '../ipfs-publication.js'
import type { EvidenceFile } from './messages.js'
import { decrypt, encrypt } from './seal.js'

const PURPOSE = Buffer.from('antseed-auditor-evidence/v1')

/** Encrypts an audit's evidence under a new key. The file can go anywhere; the key and hash go into the post. */
export function encryptEvidence(evidence: Uint8Array): { file: Buffer } & Pick<EvidenceFile, 'key' | 'hash'> {
  const key = randomBytes(32)
  const file = encrypt(key, evidence, PURPOSE)
  return { file, key: `0x${key.toString('hex')}`, hash: evidenceFileHash(file) }
}

/** Throws unless the file is the one the post names. */
export function decryptEvidence(file: Buffer, { key, hash }: Pick<EvidenceFile, 'key' | 'hash'>): Buffer {
  if (evidenceFileHash(file) !== hash) throw new Error('the encrypted evidence file is not the one the auditor posted')
  return decrypt(Buffer.from(key.slice(2), 'hex'), file, PURPOSE)
}

/** SHA-256 of the encrypted file. */
export function evidenceFileHash(file: Uint8Array): string {
  return `0x${createHash('sha256').update(file).digest('hex')}`
}

const PackedEvidenceSchema = z.object({
  version: z.literal(1),
  kind: z.literal('antseed-verifier-ipfs-publication-package'),
  runId: z.string(),
  model: z.string(),
  evidenceHash: z.string(),
  packageName: z.string(),
  files: z.array(z.object({ path: z.string(), base64: z.string() })),
})

/** An audit's whole public evidence as one file, so that whoever sends the audit can publish it. */
export function packEvidence({ fileCount: _count, totalBytes: _total, files, ...publication }: PreparedVerificationPublication): Buffer {
  const packed: z.input<typeof PackedEvidenceSchema> = {
    ...publication, files: files.map(({ path, bytes }) => ({ path, base64: Buffer.from(bytes).toString('base64') })),
  }
  return gzipSync(JSON.stringify(packed))
}

/** The publication `packEvidence` packed. Throws unless it is the evidence with `evidenceHash`. */
export function unpackEvidence(packed: Uint8Array, evidenceHash: string): PreparedVerificationPublication {
  const { files: packedFiles, ...publication } = PackedEvidenceSchema.parse(JSON.parse(gunzipSync(packed).toString('utf8')))
  const files = packedFiles.map(({ path, base64 }) => publicationFile(path, Buffer.from(base64, 'base64')))
  const read = (path: unknown) => JSON.parse(String(files.find((file) => file.path === path)?.bytes ?? 'null')) as unknown
  const index = read('publication.json') as { evidencePath?: unknown } | null
  if (canonicalHashBytes32(read(index?.evidencePath)) !== evidenceHash) throw new Error('the packed evidence is not the one the audit signed')
  return { ...publication, files, fileCount: files.length, totalBytes: files.reduce((total, file) => total + file.size, 0) }
}

/** The encrypted file's name in its upload. */
export const EVIDENCE_FILE_NAME = 'evidence.bin'

/** The upload of an encrypted evidence file. Nothing in it says what the file is about. */
export function encryptedPublication(file: Uint8Array, hash: string): PreparedVerificationPublication {
  // Two files, so that the upload is a directory like that of any evidence.
  const files = [publicationFile(EVIDENCE_FILE_NAME, file), publicationFile('README.md', Buffer.from('An encrypted file.\n'))]
  return {
    version: 1, kind: 'antseed-verifier-ipfs-publication-package', runId: '', model: '', evidenceHash: hash, packageName: EVIDENCE_FILE_NAME,
    files, fileCount: files.length, totalBytes: files.reduce((total, { size }) => total + size, 0),
  }
}
