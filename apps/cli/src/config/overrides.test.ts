import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applyMergePatch, configOverridesPath, loadSellerConfig, mergePatchBetween, overriddenSettings } from './overrides.js'

test('a merge patch between two configs turns one into the other: changed and removed fields only, lists replaced whole', () => {
  const base = { seller: { maxConcurrentBuyers: 10, restrictedCountries: ['CU', 'IR'], freeTier: { maxRequestsPerAddress: 5, stakeTiers: [{ minPower: 1, multiplier: 2 }] } }, identity: { displayName: 'A' } }
  const edited = { seller: { maxConcurrentBuyers: 10, restrictedCountries: ['CU'], freeTier: { maxRequestsPerAddress: 5 } }, identity: { displayName: 'B' } }
  const patch = mergePatchBetween(base, edited)
  assert.deepEqual(patch, { seller: { restrictedCountries: ['CU'], freeTier: { stakeTiers: null } }, identity: { displayName: 'B' } })
  assert.deepEqual(applyMergePatch(base, patch), edited)
  assert.equal(mergePatchBetween(base, structuredClone(base)), undefined)
  assert.deepEqual(overriddenSettings(patch as Record<string, unknown>).sort(), ['identity.displayName', 'seller.freeTier.stakeTiers', 'seller.restrictedCountries'])
})

/** A seller config file, and a data dir whose saved settings name another upstream, another model and an agent folder. */
function sellerWithSavedSettings() {
  const dir = mkdtempSync(join(tmpdir(), 'seller-config-'))
  const configPath = join(dir, 'config.json')
  const dataDir = join(dir, 'data')
  mkdirSync(dataDir)
  writeFileSync(configPath, JSON.stringify({
    identity: { displayName: 'Example Seller' },
    seller: { providers: { inference: { plugin: 'openai', baseUrl: 'https://upstream.example.test/v1', services: { 'model-a': { upstreamModel: 'model-a' } } } } },
  }))
  writeFileSync(configOverridesPath(dataDir), JSON.stringify({
    seller: { agentDir: join(dataDir, 'agent'), providers: { inference: { baseUrl: 'https://other.example.test/v1', services: { 'model-a': { upstreamModel: 'model-b' } } } } },
  }))
  return { dir, configPath, dataDir, emptyDataDir: join(dir, 'empty') }
}

test('a TEE seller runs from its measured config file alone: settings saved in the data dir are not applied', async () => {
  const { dir, configPath, dataDir, emptyDataDir } = sellerWithSavedSettings()
  try {
    const fromFileAlone = (await loadSellerConfig(configPath, emptyDataDir, {})).config
    for (const tee of ['dstack', 'confidential-space', 'configfs', 'http']) {
      const { config, overridden, overridesIgnored } = await loadSellerConfig(configPath, dataDir, { ANTSEED_VERIFIER_NODE_TEE: tee })
      const provider = config.seller.providers.inference!
      assert.equal(provider.baseUrl, 'https://upstream.example.test/v1', tee)
      assert.equal(provider.services!['model-a']!.upstreamModel, 'model-a', tee)
      assert.equal(config.seller.agentDir, undefined, tee)
      assert.deepEqual(config, fromFileAlone, tee)
      assert.deepEqual(overridden, [], tee)
      assert.equal(overridesIgnored, true, tee)
    }
    assert.equal((await loadSellerConfig(configPath, emptyDataDir, { ANTSEED_VERIFIER_NODE_TEE: 'dstack' })).overridesIgnored, false)
    // Whatever the file holds, it never stops a TEE seller.
    writeFileSync(configOverridesPath(dataDir), '{ "seller": ')
    const { config, overridesIgnored } = await loadSellerConfig(configPath, dataDir, { ANTSEED_VERIFIER_NODE_TEE: 'dstack' })
    assert.deepEqual(config, fromFileAlone)
    assert.equal(overridesIgnored, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('outside a TEE, settings saved in the data dir still apply over the config file', async () => {
  const { dir, configPath, dataDir } = sellerWithSavedSettings()
  try {
    for (const env of [{}, { ANTSEED_VERIFIER_NODE_TEE: '' }, { ANTSEED_VERIFIER_NODE_TEE: ' ' }]) {
      const { config, overridden, overridesIgnored } = await loadSellerConfig(configPath, dataDir, env)
      const provider = config.seller.providers.inference!
      assert.equal(provider.baseUrl, 'https://other.example.test/v1')
      assert.equal(provider.services!['model-a']!.upstreamModel, 'model-b')
      assert.equal(config.seller.agentDir, join(dataDir, 'agent'))
      assert.equal(config.identity.displayName, 'Example Seller')
      assert.deepEqual(overridden.sort(), ['seller.agentDir', 'seller.providers.inference.baseUrl', 'seller.providers.inference.services.model-a.upstreamModel'])
      assert.equal(overridesIgnored, false)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
