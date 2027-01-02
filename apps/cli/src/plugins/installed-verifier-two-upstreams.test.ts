import assert from 'node:assert/strict'
import test from 'node:test'
import { installVerifier } from './installed-verifier.test-support.js'

test('a model that only reaches the attested provider is Private, whatever upstreams the seller has for its others', async (t) => {
  const { peerId, service, seller, remove } = await installVerifier({
    addToConfig: (providers) => {
      const attested = providers['inference']
      attested.services['mixed-model'] = {}
      attested.fallbackUpstreams = [{ baseUrl: 'https://api.openai.com', services: { 'mixed-model': {} } }]
      providers['lab'] = { plugin: 'anthropic', services: { 'lab-model': {} } }
    },
  })
  t.after(remove)
  const { runVerifier } = await import('./verifier.js')
  const { teeOutcomeClassifier } = await import('../proxy/tee-verification.js')
  const { teeScope } = await import('@antseed/node/tee-status')

  const outcome = await runVerifier({ require: true, prefer: ['antseed-verifier'] }, peerId, ['verifier.antseed-verifier'], () => seller)
  assert.deepEqual([outcome.ok, outcome.sellerNodeVerified, outcome.reason], [true, true, undefined])
  const classify = teeOutcomeClassifier(peerId, outcome)
  assert.equal(classify(service).tier, 'private', classify(service).reason)
  assert.equal(classify({ provider: 'anthropic', serviceId: 'lab-model' }).tier, 'sealed')
  // Its fallback can send the prompt past the attested provider.
  assert.equal(classify({ provider: 'openai', serviceId: 'mixed-model' }).tier, 'none')
  assert.equal(classify({}).tier, 'none')
  assert.equal(teeScope({ claims: outcome.claims ?? [] }), 'seller-node')
})
