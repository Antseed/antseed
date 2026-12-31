import assert from 'node:assert/strict'
import test from 'node:test'
import { installVerifier } from './installed-verifier.test-support.js'

test('a seller\'s long list of upstreams reaches the buyer whole, and earns nothing once shortened', async (t) => {
  const { peerId, service, seller, remove } = await installVerifier({
    addToConfig: (providers) => {
      // Sorted, the first 33 origins are 1,024 characters long, and the 34th comes after them.
      for (let index = 0; index < 32; index++) {
        const id = String(index).padStart(2, '0')
        providers[`lab${id}`] = { plugin: 'openai', baseUrl: `https://lab${index === 0 ? 'a'.repeat(40) : ''}${id}.models.example`, services: { [`lab-model-${id}`]: {} } }
      }
      providers['west'] = { plugin: 'openai', baseUrl: 'https://west.example', services: { 'west-model': {} } }
    },
  })
  t.after(remove)
  const { runVerifier } = await import('./verifier.js')
  const { teeOutcomeClassifier } = await import('../proxy/tee-verification.js')
  const { TEE_UPSTREAMS_CLAIM, resolveAttestedDestinations, teeScope } = await import('@antseed/node/tee-status')

  const outcome = await runVerifier({ require: true, prefer: ['antseed-verifier'] }, peerId, ['verifier.antseed-verifier'], () => seller)
  assert.deepEqual([outcome.ok, outcome.sellerNodeVerified, outcome.reason], [true, true, undefined])
  const configured = [...new Set(resolveAttestedDestinations(outcome.sellerConfig!).map(({ origin }) => origin))].sort()
  const detail = outcome.claims!.find(({ claim }) => claim === TEE_UPSTREAMS_CLAIM)!.detail!
  assert.equal(configured.length, 34)
  assert.ok(detail.length > 1024)
  assert.deepEqual(detail.split(', '), configured)
  assert.equal(teeOutcomeClassifier(peerId, outcome)(service).tier, 'private')

  // Cut where one origin ends, every origin left is real: only the missing one tells.
  for (const partial of [configured.slice(0, -1), ['https://upstream.example']]) {
    const claims = outcome.claims!.map((claim) => (claim.claim === TEE_UPSTREAMS_CLAIM ? { ...claim, detail: partial.join(', ') } : claim))
    assert.equal(teeOutcomeClassifier(peerId, { ...outcome, claims })(service).tier, 'none')
    assert.equal(teeScope({ claims, sellerConfig: outcome.sellerConfig! }), 'seller-node')
  }
})
