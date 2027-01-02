import assert from 'node:assert/strict'
import test from 'node:test'
import { installVerifier } from './installed-verifier.test-support.js'

/** The same passing round, answered as a verifier from before the typed facts did. */
const WITHOUT_FACTS = `
import verifier from './verifier.js'
export default { ...verifier, verify: async (context) => {
  const { metadata: { teeFacts, ...metadata }, ...result } = await verifier.verify(context)
  return { ...result, metadata }
} }
`

test('an installed verifier that returns no TEE facts never earns Private, however its claims read', async (t) => {
  const { peerId, service, seller, remove } = await installVerifier({ entry: WITHOUT_FACTS })
  t.after(remove)
  const { runVerifier } = await import('./verifier.js')
  const { teeOutcomeClassifier } = await import('../proxy/tee-verification.js')

  const outcome = await runVerifier({ require: true, prefer: ['antseed-verifier'] }, peerId, ['verifier.antseed-verifier'], () => seller)
  assert.deepEqual([outcome.ok, outcome.sellerNodeVerified, outcome.teeFacts], [true, true, undefined])
  assert.ok(outcome.claims?.some((claim) => claim.claim.endsWith('seller-provider-tee-genuine') && claim.ok))
  assert.equal(teeOutcomeClassifier(peerId, outcome)(service).tier, 'none')
})
