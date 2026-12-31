import assert from 'node:assert/strict'
import test from 'node:test'
import { installVerifier } from './installed-verifier.test-support.js'

test('the verifier the CLI installs and pins returns TEE facts the CLI reads, and a confidential provider earns Private by them', async (t) => {
  const { peerId, service, pluginsDir, seller, remove } = await installVerifier()
  t.after(remove)
  const { getPluginsDir } = await import('./manager.js')
  assert.equal(getPluginsDir(), pluginsDir)
  const { runVerifier } = await import('./verifier.js')
  const { teeOutcomeClassifier } = await import('../proxy/tee-verification.js')

  const outcome = await runVerifier({ require: true, prefer: ['antseed-verifier'] }, peerId, ['verifier.antseed-verifier'], () => seller)
  assert.equal(outcome.reason, undefined)
  assert.deepEqual([outcome.ok, outcome.sellerNodeVerified], [true, true])
  assert.deepEqual(outcome.teeFacts, {
    schemaVersion: 1, nodeVerified: true, providerTeeVerified: true, providerFreshnessBound: true, providerMeasured: true,
    providerGpuCcStatus: 'absent', providerOrigin: 'https://upstream.example',
  })
  const verdict = teeOutcomeClassifier(peerId, outcome)(service)
  assert.equal(verdict.tier, 'private', verdict.reason)
})
