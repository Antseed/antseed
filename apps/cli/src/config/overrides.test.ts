import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { applyMergePatch, configOverridesPath, loadSellerConfig, mergePatchBetween, overriddenSettings, overridesInvolved } from './overrides.js'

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
      const { config, overridden, teeSeller } = await loadSellerConfig(configPath, dataDir, { ANTSEED_VERIFIER_NODE_TEE: tee })
      assert.equal(teeSeller, true, tee)
      const provider = config.seller.providers.inference!
      assert.equal(provider.baseUrl, 'https://upstream.example.test/v1', tee)
      assert.equal(provider.services!['model-a']!.upstreamModel, 'model-a', tee)
      assert.equal(config.seller.agentDir, undefined, tee)
      assert.deepEqual(config, fromFileAlone, tee)
      assert.deepEqual(overridden, [], tee)
    }
    // Whatever the file holds, it never stops a TEE seller.
    writeFileSync(configOverridesPath(dataDir), '{ "seller": ')
    const { config, teeSeller } = await loadSellerConfig(configPath, dataDir, { ANTSEED_VERIFIER_NODE_TEE: 'dstack' })
    assert.deepEqual(config, fromFileAlone)
    assert.equal(teeSeller, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('outside a TEE, settings saved in the data dir still apply over the config file', async () => {
  const { dir, configPath, dataDir } = sellerWithSavedSettings()
  try {
    for (const env of [{}, { ANTSEED_VERIFIER_NODE_TEE: '' }, { ANTSEED_VERIFIER_NODE_TEE: ' ' }]) {
      const { config, overridden, teeSeller } = await loadSellerConfig(configPath, dataDir, env)
      assert.equal(teeSeller, false)
      const provider = config.seller.providers.inference!
      assert.equal(provider.baseUrl, 'https://other.example.test/v1')
      assert.equal(provider.services!['model-a']!.upstreamModel, 'model-b')
      assert.equal(config.seller.agentDir, join(dataDir, 'agent'))
      assert.equal(config.identity.displayName, 'Example Seller')
      assert.deepEqual(overridden.sort(), ['seller.agentDir', 'seller.providers.inference.baseUrl', 'seller.providers.inference.services.model-a.upstreamModel'])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('without the TEE variable, a TEE seller attesting through configfs by default runs from its config file alone', async () => {
  const { dir, configPath, dataDir } = sellerWithSavedSettings()
  try {
    const fromFileAlone = (await loadSellerConfig(configPath, join(dir, 'empty'), {})).config
    const withVerifiers = (verifiers: unknown) => {
      const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { seller: Record<string, unknown> }
      raw.seller.verifiers = verifiers
      writeFileSync(configPath, JSON.stringify(raw))
    }
    const configfs = { hasConfigfsTsm: true }
    // antseed-verifier from --verifiers, ANTSEED_VERIFIER_SDKS or seller.verifiers, on a machine with configfs-TSM.
    for (const [env, context] of [[{}, { ...configfs, verifiersFlag: 'antseed-verifier' }], [{ ANTSEED_VERIFIER_SDKS: 'antseed-verifier' }, configfs]] as const) {
      const loaded = await loadSellerConfig(configPath, dataDir, env, context)
      assert.deepEqual([loaded.teeSeller, loaded.overridden], [true, []])
      assert.deepEqual(loaded.config, fromFileAlone)
    }
    withVerifiers(['antseed-verifier'])
    let loaded = await loadSellerConfig(configPath, dataDir, {}, configfs)
    assert.deepEqual([loaded.teeSeller, loaded.overridden], [true, []])
    assert.equal(loaded.config.seller.providers.inference!.baseUrl, 'https://upstream.example.test/v1')
    // Without configfs-TSM (antseed-verifier for an upstream's attestation), the saved settings still apply.
    loaded = await loadSellerConfig(configPath, dataDir, { ANTSEED_VERIFIER_SDKS: 'antseed-verifier' }, { verifiersFlag: 'antseed-verifier', hasConfigfsTsm: false })
    assert.deepEqual([loaded.teeSeller, loaded.config.seller.providers.inference!.baseUrl], [false, 'https://other.example.test/v1'])
    // --verifiers or ANTSEED_VERIFIER_SDKS that leave antseed-verifier out win over seller.verifiers, as at start.
    for (const [env, context] of [[{}, { ...configfs, verifiersFlag: '' }], [{ ANTSEED_VERIFIER_SDKS: '' }, configfs], [{ ANTSEED_VERIFIER_SDKS: 'other-verifier' }, configfs]] as const) {
      loaded = await loadSellerConfig(configPath, dataDir, env, context)
      assert.deepEqual([loaded.teeSeller, loaded.config.seller.providers.inference!.baseUrl], [false, 'https://other.example.test/v1'], JSON.stringify([env, context]))
    }
    // configfs-TSM without antseed-verifier: an ordinary seller on a TDX machine.
    withVerifiers(['other-verifier'])
    loaded = await loadSellerConfig(configPath, dataDir, {}, configfs)
    assert.deepEqual([loaded.teeSeller, loaded.config.seller.providers.inference!.baseUrl], [false, 'https://other.example.test/v1'])
    // An overrides file that would enable antseed-verifier never keeps saved settings on for the TEE seller it makes.
    withVerifiers(undefined)
    writeFileSync(configOverridesPath(dataDir), JSON.stringify({ seller: { verifiers: ['antseed-verifier'], agentDir: join(dataDir, 'agent') } }))
    loaded = await loadSellerConfig(configPath, dataDir, {}, configfs)
    assert.deepEqual([loaded.teeSeller, loaded.overridden], [true, []])
    assert.deepEqual(loaded.config, fromFileAlone)
    // Without configfs-TSM it is an ordinary override.
    loaded = await loadSellerConfig(configPath, dataDir, {}, { hasConfigfsTsm: false })
    assert.deepEqual([loaded.teeSeller, loaded.config.seller.agentDir], [false, join(dataDir, 'agent')])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a seller config that fails to load says whether the data dir\'s overrides file was part of it', async () => {
  const { dir, configPath, dataDir } = sellerWithSavedSettings()
  const failure = (env: NodeJS.ProcessEnv, context?: { hasConfigfsTsm: boolean }) => loadSellerConfig(configPath, dataDir, env, context).then(() => assert.fail('expected a failure'), (error: unknown) => error)
  try {
    const configText = readFileSync(configPath, 'utf8')
    // The overrides file itself is not valid JSON.
    writeFileSync(configOverridesPath(dataDir), '{ "seller": ')
    assert.equal(overridesInvolved(await failure({})), true)
    // An override makes the config invalid.
    writeFileSync(configOverridesPath(dataDir), JSON.stringify({ seller: { maxConcurrentBuyers: 0 } }))
    assert.equal(overridesInvolved(await failure({})), true)
    // A TEE seller never applies the file, so it is never to blame there.
    assert.equal((await loadSellerConfig(configPath, dataDir, { ANTSEED_VERIFIER_NODE_TEE: 'dstack' })).teeSeller, true)
    // The config file itself fails: the overrides file is not to blame, TEE or not.
    writeFileSync(configPath, '{ "seller": ')
    for (const env of [{}, { ANTSEED_VERIFIER_NODE_TEE: 'dstack' }]) assert.equal(overridesInvolved(await failure(env)), false, JSON.stringify(env))
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(configText), seller: { maxConcurrentBuyers: 0, verifiers: ['antseed-verifier'] } }))
    assert.equal(overridesInvolved(await failure({}, { hasConfigfsTsm: true })), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
