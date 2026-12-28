import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomInt } from 'node:crypto'
import type { SigningKey } from 'ethers'

/**
 * Encryption of one post for the current auditors: a random content key encrypts the state, and a copy of that key is
 * encrypted for each auditor with a key only the two of them can derive (secp256k1 ECDH of their auditor keys).
 *
 * Layout: version (1) | salt (32) | number of key slots, less one (1) | slots (60 each) | encrypted state.
 */
const VERSION = 1
const SALT_BYTES = 32
const HEADER_BYTES = 1 + SALT_BYTES + 1
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const SLOT_BYTES = IV_BYTES + KEY_BYTES + TAG_BYTES
/** Slots come in steps of 16, unused ones random, so a post does not show how many auditors can read it. */
const SLOT_STEP = 16
/** The auditor registry's own limit. */
const MAX_SLOTS = 256

/** What a post is bound to: it opens nowhere else, for no other sender and under no other time. */
export interface SealBinding {
  chainId: number
  /** Address of the auditor registry. */
  registry: string
  /** Address of the auditor who posts. */
  sender: string
  epoch: number
  /** Unix seconds when it was posted. */
  createdAt: number
}

/** `recipients` are public keys; the sender's own is among them if it should be able to read its post back. */
export function sealBox(plaintext: Buffer, key: SigningKey, recipients: readonly string[], binding: SealBinding): Buffer {
  if (recipients.length > MAX_SLOTS) throw new Error(`a post has room for ${MAX_SLOTS} auditors, not ${recipients.length}`)
  const bound = bindingBytes(binding)
  const salt = randomBytes(SALT_BYTES)
  const contentKey = randomBytes(KEY_BYTES)
  const slots = recipients.map((recipient) => encrypt(wrappingKey(key, recipient, salt, bound), contentKey, bound))
  const slotCount = Math.max(1, Math.ceil(slots.length / SLOT_STEP)) * SLOT_STEP
  while (slots.length < slotCount) slots.splice(randomInt(slots.length + 1), 0, randomBytes(SLOT_BYTES))
  return Buffer.concat([Buffer.from([VERSION]), salt, Buffer.from([slotCount - 1]), ...slots, encrypt(contentKey, plaintext, bound)])
}

/** Throws unless `key` is one of the recipients and the box is from `senderPublicKey`, untouched and for this binding. */
export function openBox(box: Buffer, key: SigningKey, senderPublicKey: string, binding: SealBinding): Buffer {
  if (box.length < HEADER_BYTES || box[0] !== VERSION) throw new Error('unknown post format')
  const bound = bindingBytes(binding)
  const salt = box.subarray(1, 1 + SALT_BYTES)
  const contentStart = HEADER_BYTES + (box[HEADER_BYTES - 1]! + 1) * SLOT_BYTES
  const unwrap = wrappingKey(key, senderPublicKey, salt, bound)
  for (let start = HEADER_BYTES; start < contentStart; start += SLOT_BYTES) {
    let contentKey: Buffer
    try {
      contentKey = decrypt(unwrap, box.subarray(start, start + SLOT_BYTES), bound)
    } catch {
      continue
    }
    return decrypt(contentKey, box.subarray(contentStart), bound)
  }
  throw new Error('the post is not for this auditor, chain, registry, epoch and time')
}

function bindingBytes(binding: SealBinding): Buffer {
  return Buffer.from([
    'antseed-auditor-channel/v1', binding.chainId, binding.registry.toLowerCase(), binding.sender.toLowerCase(), binding.epoch, binding.createdAt,
  ].join(':'))
}

function wrappingKey(key: SigningKey, publicKey: string, salt: Buffer, info: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', sharedSecret(key, publicKey), salt, info, KEY_BYTES))
}

/** What only the owners of the two keys can compute (ECDH): the x coordinate of the shared point, without the 0x04 prefix and y. */
export function sharedSecret(key: SigningKey, publicKey: string): Buffer {
  return Buffer.from(key.computeSharedSecret(publicKey).slice(4, 68), 'hex')
}

/** AES-256-GCM: IV | ciphertext | tag. */
export function encrypt(key: Buffer, plaintext: Uint8Array, associated: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(associated)
  return Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
}

export function decrypt(key: Buffer, sealed: Buffer, associated: Buffer): Buffer {
  if (sealed.length < IV_BYTES + TAG_BYTES) throw new Error('the encrypted data is cut short')
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
  decipher.setAAD(associated)
  decipher.setAuthTag(sealed.subarray(-TAG_BYTES))
  return Buffer.concat([decipher.update(sealed.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()])
}
