import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CONFIGFS_TSM_REPORT_DIR, isTeeSeller, requestedVerifierSpec, TEE_SELLER_ENV, verifiersFromRawConfig } from './tee-seller.js'

/** A string constant's value as declared in an antseed-verifier source file (`const NAME = '...'`). */
function verifierConstant(file: string, name: string): string | undefined {
  const verifierSrc = fileURLToPath(new URL('../../../../packages/antseed-verifier/src/', import.meta.url))
  const source = readFileSync(join(verifierSrc, file), 'utf8')
  return new RegExp(`\\bconst ${name}\\s*=\\s*['"]([^'"]+)['"]`).exec(source)?.[1]
}

test('the TEE variable and the configfs-TSM directory match what the verifier\'s prover reads', () => {
  // The CLI can't import them (the verifier is a plugin installed at runtime), so a rename there must fail here.
  assert.equal(verifierConstant('prover.ts', 'NODE_TEE_SOURCE'), TEE_SELLER_ENV)
  assert.equal(verifierConstant('collect/configfs.ts', 'TSM_REPORT_DIR'), CONFIGFS_TSM_REPORT_DIR)
})

test('the TEE variable set to any source makes a TEE seller, whatever else is set; blank does not', () => {
  for (const source of ['dstack', 'confidential-space', 'configfs', 'http', 'anything']) {
    assert.equal(isTeeSeller({ [TEE_SELLER_ENV]: source }, { hasConfigfsTsm: false }), true, source)
    assert.equal(isTeeSeller({ [TEE_SELLER_ENV]: source, ANTSEED_VERIFIER_SDKS: '' }, { verifiersFlag: '', hasConfigfsTsm: false }), true, source)
  }
  for (const blank of ['', ' ', '\t\n']) {
    assert.equal(isTeeSeller({ [TEE_SELLER_ENV]: blank }, { hasConfigfsTsm: false }), false, JSON.stringify(blank))
    // Blank means the prover's default source, configfs: antseed-verifier where configfs-TSM is writable still makes one.
    assert.equal(isTeeSeller({ [TEE_SELLER_ENV]: blank }, { verifiersFlag: 'antseed-verifier', hasConfigfsTsm: true }), true, JSON.stringify(blank))
  }
})

test('antseed-verifier where configfs-TSM is writable makes a TEE seller, from --verifiers, ANTSEED_VERIFIER_SDKS or seller.verifiers', () => {
  const configfs = { hasConfigfsTsm: true }
  assert.equal(isTeeSeller({}, { ...configfs, verifiersFlag: 'antseed-verifier' }), true)
  assert.equal(isTeeSeller({}, { ...configfs, verifiersFlag: 'other-verifier, Antseed-Verifier ' }), true)
  assert.equal(isTeeSeller({ ANTSEED_VERIFIER_SDKS: 'ANTSEED-VERIFIER' }, configfs), true)
  assert.equal(isTeeSeller({ ANTSEED_VERIFIER_SDKS: 'other-verifier,antseed-verifier' }, configfs), true)
  assert.equal(isTeeSeller({}, { ...configfs, configVerifiers: ['antseed-verifier'] }), true)
  assert.equal(isTeeSeller({}, { ...configfs, configVerifiers: ['other-verifier', 'Antseed-Verifier'] }), true)
})

test('an empty or other --verifiers or ANTSEED_VERIFIER_SDKS wins over seller.verifiers, as at start', () => {
  const context = { hasConfigfsTsm: true, configVerifiers: ['antseed-verifier'] }
  assert.equal(isTeeSeller({}, { ...context, verifiersFlag: '' }), false)
  assert.equal(isTeeSeller({}, { ...context, verifiersFlag: 'other-verifier' }), false)
  assert.equal(isTeeSeller({ ANTSEED_VERIFIER_SDKS: '' }, context), false)
  assert.equal(isTeeSeller({ ANTSEED_VERIFIER_SDKS: 'other-verifier' }, context), false)
  // The flag wins over the variable too.
  assert.equal(isTeeSeller({ ANTSEED_VERIFIER_SDKS: 'antseed-verifier' }, { hasConfigfsTsm: true, verifiersFlag: '' }), false)
  assert.equal(isTeeSeller({ ANTSEED_VERIFIER_SDKS: '' }, { hasConfigfsTsm: true, verifiersFlag: 'antseed-verifier' }), true)
})

test('antseed-verifier without configfs-TSM (an upstream\'s attestation), or configfs-TSM without it, is an ordinary seller', () => {
  const noConfigfs = { hasConfigfsTsm: false }
  assert.equal(isTeeSeller({}, { ...noConfigfs, verifiersFlag: 'antseed-verifier' }), false)
  assert.equal(isTeeSeller({ ANTSEED_VERIFIER_SDKS: 'antseed-verifier' }, noConfigfs), false)
  assert.equal(isTeeSeller({}, { ...noConfigfs, configVerifiers: ['antseed-verifier'] }), false)
  const configfs = { hasConfigfsTsm: true }
  assert.equal(isTeeSeller({}, configfs), false)
  assert.equal(isTeeSeller({}, { ...configfs, configVerifiers: [] }), false)
  assert.equal(isTeeSeller({}, { ...configfs, configVerifiers: ['other-verifier'] }), false)
  // A near miss is not antseed-verifier.
  assert.equal(isTeeSeller({}, { ...configfs, verifiersFlag: 'antseed-verifier-x,xantseed-verifier' }), false)
})

test('requestedVerifierSpec picks --verifiers, else ANTSEED_VERIFIER_SDKS, else seller.verifiers, else none', () => {
  const configVerifiers = ['config-a', 'config-b']
  assert.equal(requestedVerifierSpec({ verifiersFlag: 'flag', env: { ANTSEED_VERIFIER_SDKS: 'env' }, configVerifiers }), 'flag')
  assert.equal(requestedVerifierSpec({ verifiersFlag: '', env: { ANTSEED_VERIFIER_SDKS: 'env' }, configVerifiers }), '')
  assert.equal(requestedVerifierSpec({ env: { ANTSEED_VERIFIER_SDKS: 'env' }, configVerifiers }), 'env')
  assert.equal(requestedVerifierSpec({ env: { ANTSEED_VERIFIER_SDKS: '' }, configVerifiers }), '')
  assert.equal(requestedVerifierSpec({ env: {}, configVerifiers }), 'config-a,config-b')
  assert.equal(requestedVerifierSpec({ env: {} }), '')
})

test('verifiersFromRawConfig reads seller.verifiers only when it is a list', () => {
  assert.deepEqual(verifiersFromRawConfig({ seller: { verifiers: ['antseed-verifier'] } }), ['antseed-verifier'])
  assert.deepEqual(verifiersFromRawConfig({ seller: { verifiers: [] } }), [])
  for (const raw of [undefined, null, 'text', 1, [], {}, { seller: null }, { seller: 'x' }, { seller: {} }, { seller: { verifiers: 'antseed-verifier' } }, { seller: { verifiers: { 0: 'antseed-verifier' } } }]) {
    assert.equal(verifiersFromRawConfig(raw), undefined, JSON.stringify(raw))
  }
})
