import { createHash, randomBytes } from 'node:crypto'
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
