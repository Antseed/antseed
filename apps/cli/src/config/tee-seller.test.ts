import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { isTeeSeller, TEE_SELLER_ENV } from './tee-seller.js'

test('the TEE variable matches what the verifier\'s prover reads', () => {
  // The CLI can't import it (the verifier is a plugin installed at runtime), so a rename there must fail here.
  const proverPath = join(fileURLToPath(new URL('../../../../packages/antseed-verifier/src/', import.meta.url)), 'prover.ts')
  const match = /\bconst NODE_TEE_SOURCE\s*=\s*['"]([^'"]+)['"]/.exec(readFileSync(proverPath, 'utf8'))
  assert.equal(match?.[1], TEE_SELLER_ENV)
})

test('ANTSEED_VERIFIER_NODE_TEE set to any non-blank value marks a TEE seller; unset or blank does not', () => {
  for (const source of ['dstack', 'confidential-space', 'configfs', 'http']) {
    assert.equal(isTeeSeller({ [TEE_SELLER_ENV]: source }), true, source)
  }
  for (const env of [{}, { [TEE_SELLER_ENV]: '' }, { [TEE_SELLER_ENV]: ' ' }, { [TEE_SELLER_ENV]: '\t\n' }]) {
    assert.equal(isTeeSeller(env), false, JSON.stringify(env))
  }
})
