import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { SigningKey } from 'ethers'
import { openBox, sealBox, type SealBinding } from './seal.js'

const newKey = () => new SigningKey(randomBytes(32))
const [sender, reader, outsider] = [newKey(), newKey(), newKey()]
const binding: SealBinding = { chainId: 8453, registry: `0x${'aB'.repeat(20)}`, sender: `0x${'Cd'.repeat(20)}`, epoch: 7, createdAt: 1_764_000_000 }
const plaintext = randomBytes(1_000)
const box = sealBox(plaintext, sender, [sender.compressedPublicKey, reader.compressedPublicKey], binding)

test('the recipients and the sender open a box, an outsider cannot', () => {
  assert.deepEqual(openBox(box, reader, sender.compressedPublicKey, binding), plaintext)
  assert.deepEqual(openBox(box, sender, sender.compressedPublicKey, binding), plaintext)
  assert.throws(() => openBox(box, outsider, sender.compressedPublicKey, binding), /not for this auditor/)
  assert.throws(() => openBox(box, reader, outsider.compressedPublicKey, binding), /not for this auditor/)
})

test('a box opens only for its chain, registry, sender, epoch and time', () => {
  for (const change of [
    { chainId: 84_532 }, { registry: `0x${'12'.repeat(20)}` }, { sender: `0x${'34'.repeat(20)}` }, { epoch: 8 }, { createdAt: 1_764_000_001 },
  ]) {
    assert.throws(() => openBox(box, reader, sender.compressedPublicKey, { ...binding, ...change }), /not for this auditor/, JSON.stringify(change))
  }
})

test('a changed or cut box never opens to something else', () => {
  // Version, salt, slot count, content IV, content and tag: every part but the slots of others.
  const contentStart = 34 + 16 * 60
  for (const position of [0, 1, 33, contentStart, contentStart + 100, box.length - 1]) {
    const changed = Buffer.from(box)
    changed[position]! ^= 1
    assert.throws(() => openBox(changed, reader, sender.compressedPublicKey, binding), `byte ${position}`)
  }
  for (const length of [0, 1, 33, 34, 500, contentStart, box.length - 1]) {
    assert.throws(() => openBox(box.subarray(0, length), reader, sender.compressedPublicKey, binding), `length ${length}`)
  }
})

test('the size of a box does not show how many auditors can read it', () => {
  const sizes = [1, 2, 16].map((count) => sealBox(plaintext, sender, Array.from({ length: count }, () => newKey().compressedPublicKey), binding).length)
  assert.deepEqual(new Set(sizes), new Set([box.length]))
  const many = Array.from({ length: 255 }, () => newKey().compressedPublicKey)
  assert.deepEqual(openBox(sealBox(plaintext, sender, [...many, reader.compressedPublicKey], binding), reader, sender.compressedPublicKey, binding), plaintext)
})
