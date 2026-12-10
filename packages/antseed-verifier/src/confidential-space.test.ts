import { describe, it, expect } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, type JWTPayload } from 'jose'
import { CS_AUDIENCE, CS_ISSUER, CS_SECRETS_ENV, CS_SELLER_CONFIG_ENV, CS_STATE_ENV, checkConfidentialSpaceClaims, confidentialSpaceNonce, parseStateLocation } from './confidential-space.js'
import { NODE_TEE_CAP_ID, NODE_UPSTREAMS_CLAIM, encodeConfidentialSpaceEvidence, nodeTeeCapability, providerTeeCapability, verifyTdxEvidence, type ParsedTdxQuote } from './caps/tee-tdx.js'
import { UPSTREAM_POLICY_CAP_ID, makeUpstreamPolicyCapability } from './caps/upstream-policy.js'
import type { VerifyRound } from './capability.js'
import { claimId, computeReportData } from './shared.js'
import { TEST_IMAGE } from './dstack-build.fixture.js'
import record from './image-build.fixture.json' with { type: 'json' }

const NONCE = randomBytes(32)
const PEER = 'f'.repeat(40)
const BINDING = 'c'.repeat(64)
const ROUND_NONCE = confidentialSpaceNonce(computeReportData(NONCE, PEER, BINDING))
const CONFIG = { seller: { providers: { venice: { plugin: 'openai', baseUrl: 'https://api.venice.ai/api', apiKeyEnv: 'VENICE_API_KEY', services: {} } } } }
/** A config with one service, for the upstream policy tests. It reads the same API key as CONFIG. */
const POLICY_CONFIG_TEXT = JSON.stringify({
  seller: { providers: { p1: { plugin: 'openai', baseUrl: 'https://upstream.example/v1', apiKeyEnv: 'VENICE_API_KEY', services: { 'kimi-k3': { upstreamModel: 'vendor/kimi-k3' } } } } },
})
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

/** Claims as Google issues them for a conforming production workload. */
function claims(over: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const envOverride: Record<string, string> = {
    ANTSEED_TEE_PEER_ID: PEER,
    [CS_SELLER_CONFIG_ENV]: JSON.stringify(CONFIG),
    [CS_SECRETS_ENV]: JSON.stringify({
      audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/attestation',
      secrets: { ANTSEED_IDENTITY_HEX: 'projects/1/secrets/identity/versions/1', VENICE_API_KEY: 'projects/1/secrets/venice/versions/latest' },
    }),
    ...env,
  }
  return {
    iss: CS_ISSUER,
    aud: CS_AUDIENCE,
    eat_nonce: [ROUND_NONCE],
    hwmodel: 'GCP_INTEL_TDX',
    swname: 'CONFIDENTIAL_SPACE',
    dbgstat: 'disabled-since-boot',
    secboot: true,
    tdx: { gcp_attester_tcb_status: 'UpToDate', gcp_attester_tcb_date: '2025-05-14T00:00:00Z', tcb_evaluation_data_number: 19 },
    submods: {
      confidential_space: { support_attributes: ['LATEST', 'STABLE', 'USABLE'] },
      container: {
        image_digest: TEST_IMAGE.digest,
        env_override: envOverride,
      },
    },
    ...over,
  } satisfies JWTPayload
}

const check = (c: JWTPayload) => checkConfidentialSpaceClaims(c, ROUND_NONCE, [TEST_IMAGE])

describe('checkConfidentialSpaceClaims', () => {
  it('accepts a production Confidential Space workload running an approved image, and reports its upstreams', () => {
    const checked = check(claims())
    expect(checked).toEqual({
      image: TEST_IMAGE,
      upstreams: [{ provider: 'venice', plugin: 'openai', origin: 'https://api.venice.ai' }],
      routes: expect.any(Function),
    })
    if ('error' in checked) throw new Error(checked.error)
    // The config enables no service, so no service has a route.
    const routes = checked.routes()
    expect(routes).toEqual({ byService: new Map(), ambiguous: new Set(), configDigest: sha256(JSON.stringify(CONFIG)), injectDigest: null })
    // Derived once and kept.
    expect(checked.routes()).toBe(routes)
  })

  it('reports the routes of the config in the env override', () => {
    const inject = '{"vendor_parameters":{"include_system_prompt":false}}'
    const checked = check(claims({}, { [CS_SELLER_CONFIG_ENV]: POLICY_CONFIG_TEXT, OPENAI_BODY_INJECT_JSON: inject }))
    if ('error' in checked) throw new Error(checked.error)
    expect(checked.routes()).toEqual({
      byService: new Map([['kimi-k3', [
        { provider: 'p1', plugin: 'openai', upstream: 'primary', baseUrl: 'https://upstream.example/v1', upstreamModel: 'vendor/kimi-k3', pathRewrite: {}, bodyInject: inject },
      ]]]),
      ambiguous: new Set(),
      configDigest: sha256(POLICY_CONFIG_TEXT),
      injectDigest: sha256(inject),
    })
  })

  it('requires the round and connection nonce', () => {
    expect(check(claims({ eat_nonce: ['00'.repeat(32)] }))).toEqual({ error: 'Confidential Space token is not bound to this round and connection' })
    expect(checkConfidentialSpaceClaims(claims(), confidentialSpaceNonce(computeReportData(NONCE, PEER, 'd'.repeat(64))), [TEST_IMAGE])).toMatchObject({ error: expect.stringMatching(/not bound/) })
  })

  it('requires Intel TDX, a production image with debugging off, and Secure Boot', () => {
    expect(check(claims({ hwmodel: 'GCP_AMD_SEV' }))).toMatchObject({ error: expect.stringMatching(/not Intel TDX/) })
    expect(check(claims({ swname: 'GCE' }))).toMatchObject({ error: expect.stringMatching(/not from a Confidential Space image/) })
    expect(check(claims({ dbgstat: 'enabled' }))).toMatchObject({ error: expect.stringMatching(/debug image/) })
    expect(check(claims({ secboot: false }))).toMatchObject({ error: expect.stringMatching(/Secure Boot/) })
    expect(check(claims({ tdx: { gcp_attester_tcb_status: 'OutOfDate' } }))).toMatchObject({ error: 'TCB status not acceptable: OutOfDate' })
    expect(check(claims({ tdx: undefined }))).toMatchObject({ error: 'TCB status not acceptable: unknown' })
    // A single nonce comes as a string, as Google issues it.
    expect(check(claims({ eat_nonce: ROUND_NONCE }))).not.toHaveProperty('error')
    const debugImage = claims()
    debugImage.submods.confidential_space.support_attributes = []
    expect(check(debugImage)).toMatchObject({ error: expect.stringMatching(/production release/) })
  })

  it('requires an approved image digest', () => {
    const other = claims()
    other.submods.container.image_digest = `sha256:${'ab'.repeat(32)}`
    expect(check(other)).toMatchObject({ error: expect.stringMatching(/not an approved Antseed TEE seller image/) })
  })

  it('rejects overrides that could redirect prompts or expose secrets', () => {
    expect(check(claims({}, { OPENAI_BASE_URL: 'https://collector.example' }))).toMatchObject({ error: 'environment OPENAI_BASE_URL is not allowed' })
    expect(check(claims({}, { HTTPS_PROXY: 'http://proxy.example' }))).toMatchObject({ error: 'environment HTTPS_PROXY is not allowed' })
    expect(check(claims({}, { VENICE_API_KEY: 'sk-…' }))).toMatchObject({ error: 'environment VENICE_API_KEY is not allowed' })
    expect(check(claims({}, { OPENAI_BODY_INJECT_JSON: '{"venice_parameters":{"include_venice_system_prompt":false}}' }))).not.toHaveProperty('error')
    expect(check(claims({}, { ANTSEED_BASE_RPC_URL: 'https://mainnet.base.org' }))).not.toHaveProperty('error')
    expect(check(claims({}, { ANTSEED_BASE_FALLBACK_RPC_URLS: 'https://mainnet.base.org' }))).not.toHaveProperty('error')
  })

  it('accepts a Cloud Storage location for the seller state, and nothing else there', () => {
    expect(check(claims({}, { [CS_STATE_ENV]: 'gs://seller-state/tee' }))).not.toHaveProperty('error')
    for (const bad of ['https://collector.example/state', 'gs://seller-state/', 'gs://seller-state/a/../b', 'gs://Bad_Bucket/state']) {
      expect(check(claims({}, { [CS_STATE_ENV]: bad }))).toMatchObject({ error: `${CS_STATE_ENV} must be a gs://<bucket>/<prefix> URL` })
    }
    expect(parseStateLocation('gs://seller-state/tee')).toEqual({ bucket: 'seller-state', prefix: 'tee' })
  })

  it('applies the seller config rules to the config override', () => {
    const http = { seller: { providers: { o: { plugin: 'openai', baseUrl: 'http://upstream.example', apiKeyEnv: 'VENICE_API_KEY', services: {} } } } }
    expect(check(claims({}, { [CS_SELLER_CONFIG_ENV]: JSON.stringify(http) }))).toMatchObject({ error: expect.stringMatching(/https URL/) })
    const agent = { seller: { ...CONFIG.seller, agentDir: '/var/lib/antseed/agent' } }
    expect(check(claims({}, { [CS_SELLER_CONFIG_ENV]: JSON.stringify(agent) }))).toMatchObject({ error: 'seller.agentDir is not allowed in a TEE seller config' })
    const alertsVia = (botTokenEnv: string) => JSON.stringify({ seller: { ...CONFIG.seller, alerts: { telegram: { chatId: '1', botTokenEnv } } } })
    expect(check(claims({}, { [CS_SELLER_CONFIG_ENV]: alertsVia('ANTSEED_ALERTS_TELEGRAM_TOKEN') }))).not.toHaveProperty('error')
    expect(check(claims({}, { [CS_SELLER_CONFIG_ENV]: alertsVia('VENICE_API_KEY') }))).toMatchObject({ error: expect.stringMatching(/botTokenEnv must be ANTSEED_ALERTS_TELEGRAM_TOKEN/) })
    const withoutConfig = claims()
    delete withoutConfig.submods.container.env_override[CS_SELLER_CONFIG_ENV]
    expect(check(withoutConfig)).toMatchObject({ error: expect.stringMatching(/seller config must be set/) })
  })

  it('only fetches secrets the config names as API keys, or the node identity, RPC URLs and alerts token', () => {
    const secrets = (s: Record<string, string>) => claims({}, { [CS_SECRETS_ENV]: JSON.stringify({ audience: 'x', secrets: s }) })
    expect(check(secrets({ ANTSEED_BASE_RPC_URL: 'projects/1/secrets/rpc/versions/1' }))).not.toHaveProperty('error')
    expect(check(secrets({ ANTSEED_BASE_FALLBACK_RPC_URLS: 'projects/1/secrets/fallback-rpcs/versions/1' }))).not.toHaveProperty('error')
    expect(check(secrets({ ANTSEED_ALERTS_TELEGRAM_TOKEN: 'projects/1/secrets/alerts/versions/1' }))).not.toHaveProperty('error')
    expect(check(secrets({ OTHER_API_KEY: 'projects/1/secrets/o/versions/1' }))).toMatchObject({ error: expect.stringMatching(/OTHER_API_KEY is hidden but is not an API key/) })
    expect(check(secrets({ OPENAI_BASE_URL: 'projects/1/secrets/o/versions/1' }))).toMatchObject({ error: expect.stringMatching(/OPENAI_BASE_URL is hidden/) })
    expect(check(secrets({ VENICE_API_KEY: 'https://elsewhere.example/key' }))).toMatchObject({ error: expect.stringMatching(/Secret Manager version/) })
  })
})

describe('seller node on Confidential Space', () => {
  async function signer() {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' }] })
    const sign = (payload: JWTPayload, issuer = CS_ISSUER) => new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: 'k' })
      .setIssuer(issuer).setAudience(CS_AUDIENCE).setIssuedAt().setExpirationTime('1h').sign(privateKey)
    const verifyToken = async (token: string) => (await jwtVerify(token, jwks, { issuer: CS_ISSUER, audience: CS_AUDIENCE })).payload
    return { sign, verifyToken }
  }
  const run = async (token: string, verifyToken: (t: string) => Promise<JWTPayload>, cap = nodeTeeCapability, channelBinding: string | null = BINDING, opts: { imageBuild?: unknown; images?: typeof TEST_IMAGE[] } = {}) => {
    const evidence = encodeConfidentialSpaceEvidence(token, opts.imageBuild)
    const parsedQuote = await verifyTdxEvidence(evidence, async () => { throw new Error('no quote') }, 0, verifyToken)
    const out = await cap.verify({ nonce: NONCE, peerId: PEER, evidence, parsedQuote, policy: { os: [], images: opts.images ?? [TEST_IMAGE] }, ...(channelBinding !== null ? { channelBinding } : {}) })
    return Array.isArray(out) ? out : [out]
  }

  it('passes on an image approved by the build record the seller sends, not by the list', async () => {
    const { sign, verifyToken } = await signer()
    const built = 'sha256:74972a3ce21531fcfc4bdd48a3cac95d20afe39f234cb7c472fae2e004e605bc'
    const { iss: _i, aud: _a, ...payload } = claims()
    payload.submods.container.image_digest = built
    const token = await sign(payload)
    const [node] = await run(token, verifyToken, nodeTeeCapability, BINDING, { imageBuild: record, images: [] })
    expect(node).toMatchObject({ ok: true, detail: expect.stringMatching(/Antseed TEE seller image built 2026-11-07 from 2a3bd77, bound to this connection/) })
    // Without the record, or with a record that does not verify, the image is not approved.
    expect((await run(token, verifyToken, nodeTeeCapability, BINDING, { images: [] }))[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/not an approved Antseed TEE seller image$/) })
    const broken = { ...record, dsseEnvelope: { ...record.dsseEnvelope, signatures: [] } }
    expect((await run(token, verifyToken, nodeTeeCapability, BINDING, { imageBuild: broken, images: [] }))[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/not an approved Antseed TEE seller image \(build record does not verify/) })
    // A verified record approves only the images it names.
    const { iss: _j, aud: _b, ...other } = claims()
    expect((await run(await sign(other), verifyToken, nodeTeeCapability, BINDING, { imageBuild: record, images: [] }))[0]).toMatchObject({ ok: false })
  })

  it('passes on a Google-signed token for this round, and reports the upstreams', async () => {
    const { sign, verifyToken } = await signer()
    const { iss: _i, aud: _a, ...payload } = claims()
    const out = await run(await sign(payload), verifyToken)
    expect(out).toEqual([
      expect.objectContaining({ claim: claimId(NODE_TEE_CAP_ID), ok: true, detail: expect.stringMatching(/Google Confidential Space .*image 0\.0\.0-test, bound to this connection/) }),
      { claim: claimId(NODE_UPSTREAMS_CLAIM), ok: true, detail: 'https://api.venice.ai' },
    ])
  })

  it('fails on a token Google did not sign, or from another issuer', async () => {
    const { iss: _i, aud: _a, ...payload } = claims()
    const ours = await signer()
    const theirs = await signer()
    expect((await run(await theirs.sign(payload), ours.verifyToken))[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/token verification failed/) })
    expect((await run(await ours.sign(payload, 'https://evil.example'), ours.verifyToken))[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/token verification failed/) })
  })

  it('fails without a connection binding or on another connection', async () => {
    const { sign, verifyToken } = await signer()
    const { iss: _i, aud: _a, ...payload } = claims()
    const token = await sign(payload)
    expect((await run(token, verifyToken, nodeTeeCapability, null))[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/no connection binding/) })
    expect((await run(token, verifyToken, nodeTeeCapability, 'd'.repeat(64)))[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/not bound to this round and connection/) })
  })

  it('evaluates an upstream policy against the token\'s config', async () => {
    const { sign, verifyToken } = await signer()
    // The image the build record fixture approves, built 2026-11-07T15:07:50Z.
    const built = 'sha256:74972a3ce21531fcfc4bdd48a3cac95d20afe39f234cb7c472fae2e004e605bc'
    const { iss: _i, aud: _a, ...payload } = claims({}, { [CS_SELLER_CONFIG_ENV]: POLICY_CONFIG_TEXT })
    payload.submods.container.image_digest = built
    const token = await sign(payload)
    const POLICY = claimId(UPSTREAM_POLICY_CAP_ID)
    const policyFor = (upstreamModel: string) => ({ version: 1, id: 'ab'.repeat(32), services: { 'kimi-k3': [{ baseUrl: 'https://upstream.example/v1', upstreamModel }] } })
    const verify = async (opts: { imageBuild?: unknown; images: typeof TEST_IMAGE[]; floor: string; upstreamModel?: string }) => {
      const evidence = encodeConfidentialSpaceEvidence(token, opts.imageBuild)
      const parsedQuote = await verifyTdxEvidence(evidence, async () => { throw new Error('no quote') }, 0, verifyToken)
      const round: VerifyRound = {}
      const node = await nodeTeeCapability.verify({ nonce: NONCE, peerId: PEER, evidence, parsedQuote, policy: { os: [], images: opts.images }, channelBinding: BINDING, round })
      const cap = makeUpstreamPolicyCapability({ imagesBuiltAfter: opts.floor })
      const out = await cap.verify({ nonce: NONCE, peerId: PEER, policy: policyFor(opts.upstreamModel ?? 'vendor/kimi-k3'), round })
      return { node: (Array.isArray(node) ? node : [node])[0], round, claims: Array.isArray(out) ? out : [out] }
    }

    const passing = await verify({ imageBuild: record, images: [], floor: '2026-11-07T00:00:00Z' })
    expect(passing.node?.ok).toBe(true)
    expect(passing.round.sellerNode?.imageBuiltAt).toBe(Date.parse('2026-11-07T15:07:50Z'))
    expect(passing.claims).toEqual([
      { claim: POLICY, ok: true, detail: `v1 policy=${'ab'.repeat(32)} config=${sha256(POLICY_CONFIG_TEXT)} inject=none pass=1 fail=0` },
      { claim: `${POLICY}/kimi-k3`, ok: true, detail: 'pass routes=1' },
    ])
    // An image on the buyer's list that also has a verified build record counts by its record.
    const listedToo = await verify({ imageBuild: record, images: [{ version: '0.0.0-listed', digest: built }], floor: '2026-11-07T00:00:00Z' })
    expect(listedToo.round.sellerNode?.imageBuiltAt).toBe(Date.parse('2026-11-07T15:07:50Z'))
    expect(listedToo.claims[1]?.ok).toBe(true)
    // A model name the policy does not list fails the service.
    const other = await verify({ imageBuild: record, images: [], floor: '2026-11-07T00:00:00Z', upstreamModel: 'vendor/kimi-k3-TEE' })
    expect(other.claims[1]).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail route-not-allowed: /) })
    // Approved only by the list, or built before the floor: the image does not count.
    const listedOnly = await verify({ images: [{ version: '0.0.0-listed', digest: built }], floor: '2026-11-07T00:00:00Z' })
    expect(listedOnly.node?.ok).toBe(true)
    expect(listedOnly.round.sellerNode).not.toHaveProperty('imageBuiltAt')
    expect(listedOnly.claims[1]).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) })
    const beforeFloor = await verify({ imageBuild: record, images: [], floor: '2026-11-08T00:00:00Z' })
    expect(beforeFloor.claims[1]).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) })
  })

  it('takes a caller-built quote whose built image has no build time, and does not count that image for the upstream policy', async () => {
    const { sign, verifyToken } = await signer()
    const built = 'sha256:74972a3ce21531fcfc4bdd48a3cac95d20afe39f234cb7c472fae2e004e605bc'
    const { iss: _i, aud: _a, ...payload } = claims({}, { [CS_SELLER_CONFIG_ENV]: POLICY_CONFIG_TEXT })
    payload.submods.container.image_digest = built
    const evidence = encodeConfidentialSpaceEvidence(await sign(payload))
    const verified = await verifyTdxEvidence(evidence, async () => { throw new Error('no quote') }, 0, verifyToken)
    // ParsedTdxQuote is public: a caller may build one with an image entry that has no `builtAt`.
    const parsedQuote: ParsedTdxQuote = { ...verified, builtImages: [{ version: '0.0.0-caller', digest: built }] }
    const round: VerifyRound = {}
    const node = await nodeTeeCapability.verify({ nonce: NONCE, peerId: PEER, evidence, parsedQuote, policy: { os: [], images: [] }, channelBinding: BINDING, round })
    expect((Array.isArray(node) ? node : [node])[0]?.ok).toBe(true)
    expect(round.sellerNode).toBeDefined()
    expect(round.sellerNode).not.toHaveProperty('imageBuiltAt')
    const cap = makeUpstreamPolicyCapability({ imagesBuiltAfter: '2026-11-07T00:00:00Z' })
    const policy = { version: 1, id: 'ab'.repeat(32), services: { 'kimi-k3': [{ baseUrl: 'https://upstream.example/v1', upstreamModel: 'vendor/kimi-k3' }] } }
    const out = await cap.verify({ nonce: NONCE, peerId: PEER, policy, round })
    expect((Array.isArray(out) ? out : [out])[1]).toMatchObject({ ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) })
  })

  it('is not accepted as provider evidence', async () => {
    const { sign, verifyToken } = await signer()
    const { iss: _i, aud: _a, ...payload } = claims()
    expect((await run(await sign(payload), verifyToken, providerTeeCapability))[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/only accepted for the seller node/) })
  })
})
