import { test } from 'node:test'
import assert from 'node:assert/strict'
import { depositQr } from './deposit.js'

const URI = 'ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=0x0000000000000000000000000000000000000001'

test('deposit QR: a terminal gets the ANSI-colored code', async () => {
  assert.match(await depositQr(URI, true), /\u001b\[/)
})

test('deposit QR: a pipe or an agent gets plain Unicode blocks with no escape codes', async () => {
  const qr = await depositQr(URI, false)
  assert.doesNotMatch(qr, /\u001b/)
  assert.match(qr, /[█▀▄]{7}/)
  assert.equal(qr, qr.trimEnd())
})
