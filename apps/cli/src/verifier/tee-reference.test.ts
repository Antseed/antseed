import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test, { type TestContext } from 'node:test'
import type { VerifyResult } from '@antseed/node'
import { TEE_REQUIRED_CLAIMS, type TeeEvidence } from '@antseed/node/tee-status'
import type { VerifierCLIConfig } from '../config/types.js'
import { setAuditedModelsForTesting } from './audited-models.js'
import { referenceFixture } from './model-audit-fixtures.test-support.js'
import { createReferenceRequestLimiter } from './model-reference.js'
import { bankRouteOracle, type ReferenceOracle } from './reference-oracle.js'
import { teeAttestationPath } from './tee-reference.js'
import { TEE_PEER, TEE_SERVICE, attestedVerdict, startTeeBuyer, type TeeBuyer } from './tee-reference.test-support.js'

const MODEL = 'maker/glm-5.3'
setAuditedModelsForTesting({ 'model-a': { upstreamModel: MODEL, contrastModels: [] } })

const config: VerifierCLIConfig = {
  referenceRetryBaseDelayMs: 1,
  upstreams: { attested: { type: 'antseed', peerId: TEE_PEER, requireTee: true } },
  models: { 'model-a': {
    pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }, contrastModels: ['contrast-a'],
    upstream: { name: 'attested', model: TEE_SERVICE, pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
  } },
  referenceEndpoint: { baseUrl: 'https://reference.test/v1', sourceId: 'trusted', trust: 'trusted' },
}
const enrolledOn = (sourceId: string) => ({ ...referenceFixture('model-a'), provenance: { sourceId, trust: 'trusted' as const } })
const bank = enrolledOn(`trusted:antseed-tee:${TEE_PEER}:${TEE_SERVICE}`)
const nonce = (digit: string): string => digit.repeat(64)

function oracleOn(buyer: TeeBuyer): ReferenceOracle {
  return bankRouteOracle({ model: 'model-a', config, catalog: async () => null, buyerProxyPort: buyer.port, buyerDataDir: buyer.dataDir })
}
const countTokens = async (oracle: ReferenceOracle, texts = ['count me']) =>
  (await oracle.inputTokens(bank, texts, { maxTokens: 16, limiter: createReferenceRequestLimiter(config) })).results

test('an attested seller on a trusted upstream answers an audit\'s token counts and replies, each tied to its raw attestation', async (context) => {
  const verdict = attestedVerdict('zai-org-glm-5-3', nonce('1'))
  const buyer = await startTeeBuyer(context, verdict, (prompt) => `echo ${prompt}`)
  const oracle = oracleOn(buyer)
  const limiter = createReferenceRequestLimiter(config)

  const counted = await oracle.inputTokens(bank, ['one', 'two'], { maxTokens: 16, limiter })
  assert.deepEqual(counted.results.map((result) => [result.inputTokens, result.attestation, result.failure]), [[7, nonce('1'), null], [7, nonce('1'), null]])
  assert.deepEqual([counted.upstream.type, counted.upstream.attested, counted.upstream.peerId], ['antseed', true, TEE_PEER])
  const replied = await oracle.replies(bank, { contents: ['three'], maxTokens: 16 }, { limiter })
  assert.equal(replied.results[0]!.attestation, nonce('1'))
  assert.match(new TextDecoder().decode(replied.results[0]!.response!.body), /echo three/)
  // One upstream, but Venice may hand the request on: not proven to be one host.
  assert.deepEqual([replied.oneProvider, replied.provenOneProvider], [true, false])

  assert.equal(buyer.asked.length, 3)
  assert.ok(buyer.asked.every(({ headers }) => headers['x-antseed-require-tee'] === '1' && headers['x-antseed-pin-peer'] === TEE_PEER))
  const kept = JSON.parse(await readFile(teeAttestationPath(buyer.dataDir, nonce('1')), 'utf8')) as TeeEvidence
  assert.deepEqual(kept.attestation, verdict.attestation)
  assert.deepEqual(kept.claims, verdict.claims)
})

/** The reference is refused for `reason`, and the seller was sent `asked` questions. */
async function refuses(context: TestContext, verdict: VerifyResult, reason: RegExp, options: { namesAttestation?: boolean; asked?: number } = {}): Promise<void> {
  const buyer = await startTeeBuyer(context, verdict, () => 'answer', options)
  const [result] = await countTokens(oracleOn(buyer))
  assert.equal(result!.inputTokens, null)
  assert.match(result!.failure!, reason)
  assert.equal(buyer.asked.length, options.asked ?? 0)
}

const passing = TEE_REQUIRED_CLAIMS.map((claim) => ({ claim, ok: true }))
for (const [name, change, reason] of [
  ['its upstream is not trusted', { provider: { baseUrl: 'https://upstream.example' } }, /sends reference-service to https:\/\/upstream\.example, which is not a trusted reference upstream/],
  ['a fallback upstream may answer', { provider: { fallbackUpstreams: [{ baseUrl: 'https://api.venice.ai' }] } }, /fallback upstream/],
  ['it serves another model', { service: { upstreamModel: 'glm-5.3-flash' } }, /as glm-5\.3-flash, not maker\/glm-5\.3/],
  ['its config does not offer the service', { service: { enabled: false } }, /does not offer reference-service/],
  ['a provider names no services', { provider: { services: {} } }, /lists no services/],
  ['it swaps the model in each request', { bodyInject: '{"model":"glm-5.3-flash"}' }, /OPENAI_BODY_INJECT_JSON changes requests/],
  ['Venice adds its own system prompt', { bodyInject: null }, /adds its own system prompt/],
  ['a required claim fails', { result: { claims: [{ ...passing[0]!, ok: false }, passing[1]!] } }, /cannot be the reference/],
  ['a passing verdict leaves out a required claim', { result: { claims: [passing[0]!] } }, /Required seller-node claims did not pass/],
  ['the verifier returns no raw attestation', { result: { attestation: undefined } }, /returned no raw attestation/],
  ['local node builds are accepted', { localOverrides: ['ANTSEED_VERIFIER_NODE_BUILDS'] }, /weaken the check \(ANTSEED_VERIFIER_NODE_BUILDS\)/],
  ['another token key URL is used', { localOverrides: ['ANTSEED_VERIFIER_CS_JWKS_URL'] }, /weaken the check \(ANTSEED_VERIFIER_CS_JWKS_URL\)/],
  ['fewer claims are required', { localOverrides: ['ANTSEED_VERIFIER_REQUIRED_CAPS'] }, /weaken the check \(ANTSEED_VERIFIER_REQUIRED_CAPS\)/],
] as Array<[string, Parameters<typeof attestedVerdict>[2], RegExp]>) {
  test(`an attested reference is refused before any question is sent when ${name}`, async (context) => {
    await refuses(context, attestedVerdict('glm-5.3', nonce('2'), change), reason)
  })
}

test('an answer whose attestation the buyer proxy does not name is no reference answer', async (context) => {
  await refuses(context, attestedVerdict('glm-5.3', nonce('3')), /did not name the attestation of its answer/, { namesAttestation: false, asked: 3 })
})

test('a seller attested again on another upstream loses its answer and is asked nothing more, and its round is kept', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('4')), () => 'answer')
  const oracle = oracleOn(buyer)
  assert.equal((await countTokens(oracle))[0]!.inputTokens, 7)

  await buyer.reattest(attestedVerdict('glm-5.3', nonce('5')))
  assert.deepEqual((await countTokens(oracle)).map((result) => [result.inputTokens, result.attestation]), [[7, nonce('5')]], 'a new round that qualifies goes on')

  await buyer.reattest(attestedVerdict('glm-5.3', nonce('6'), { provider: { baseUrl: 'https://upstream.example' } }))
  const [refused] = await countTokens(oracle)
  assert.equal(refused!.inputTokens, null)
  assert.match(refused!.failure!, /not a trusted reference upstream/)
  assert.equal(buyer.asked.length, 3, 'the one answer that showed the change, and no retry')
  const kept = JSON.parse(await readFile(teeAttestationPath(buyer.dataDir, nonce('6')), 'utf8')) as TeeEvidence
  assert.equal(kept.attestation?.nonce, nonce('6'))
})

test('a bank enrolled on the same seller without attestation is not asked as an attested one', async (context) => {
  const buyer = await startTeeBuyer(context, attestedVerdict('glm-5.3', nonce('7')), () => 'answer')
  const limiter = createReferenceRequestLimiter(config)
  await assert.rejects(oracleOn(buyer).inputTokens(enrolledOn(`trusted:antseed:${TEE_PEER}:${TEE_SERVICE}`), ['x'], { maxTokens: 16, limiter }), /but this bank was enrolled on/)
  assert.equal(buyer.asked.length, 0)
})
