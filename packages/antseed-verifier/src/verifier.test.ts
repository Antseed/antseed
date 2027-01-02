import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import type { SellerRequest, SellerResponse, VerifyContext, VerifyResult } from './antseed-node-types.js'
import verifierPlugin, { runVerify } from './verifier.js'
import prover from './prover.js'
import { noncePubkeySha256V1 } from './report-data.js'
import {
  ATTEST_PATH,
  VERIFIER_ID,
  bundleDigest,
  claimId,
  computeReportData,
  decodeAttestRequest,
  decodeAttestResponse,
  encodeAttestRequest,
  encodeAttestResponse,
  sellerBoundPreimage,
} from './shared.js'
import { encodeConfidentialSpaceEvidence, encodeTeeTdxEvidence, type TdMeasurements, type VerifyQuoteFn } from './caps/tee-tdx.js'
import { CS_AUDIENCE, CS_ISSUER, CS_SECRETS_ENV, CS_SELLER_CONFIG_ENV, CS_SELLER_CONFIG_GZ_ENV, MAX_SELLER_CONFIG_BYTES, confidentialSpaceNonce, type VerifyConfidentialSpaceTokenFn } from './confidential-space.js'
import { evmAddressFromPrivateKey, signerFromPrivateKey } from './caps/seller-bound.js'
import { PROVIDER_CLAIMS_CAP_ID, claimsReportData } from './caps/provider-claims.js'
import { MAX_ATTESTED_BODY_INJECT_LENGTH, MAX_ATTESTED_CONFIG_JSON_LENGTH } from './index.js'
import { TEST_IMAGE, appCompose, bootEvents, referenceCompose, testBuilds, withSellerConfigContent } from './dstack-build.fixture.js'
import {
  MAX_ATTESTED_BODY_INJECT_LENGTH as NODE_MAX_ATTESTED_BODY_INJECT_LENGTH,
  MAX_ATTESTED_CONFIG_JSON_LENGTH as NODE_MAX_ATTESTED_CONFIG_JSON_LENGTH,
  DEFAULT_TEE_UPSTREAM_POLICY,
  classifyTeeEvidence,
  parseAttestedSellerConfig,
  parseAttestedTeeFacts,
} from '../../node/src/verification/tee-status.js'

// A seller key pair. seller-bound signatures must recover to this peer id.
const PRIV = '03'.repeat(32)
const PEER = evmAddressFromPrivateKey(PRIV)
const sign = signerFromPrivateKey(PRIV)

/** Session hash of the buyer's connection, as the buyer's node reports it on the response. */
const BINDING = 'c'.repeat(64)

// The stub DCAP's measurements (MRTD 07…, RTMR0-2 zero, RTMR3 measuring APP) are an approved seller build for these tests.
const APP = appCompose(referenceCompose())
const BOOT = bootEvents(APP)
beforeAll(() => { process.env['ANTSEED_VERIFIER_NODE_BUILDS'] = JSON.stringify(testBuilds('07'.repeat(48))) })
afterAll(() => { delete process.env['ANTSEED_VERIFIER_NODE_BUILDS'] })

const NODE = claimId('seller-node-tee-genuine')
const PROVIDER = claimId('seller-provider-tee-genuine')
const BOUND = claimId('seller-bound')
const MEASURED = claimId('seller-provider-measured-image')

function td(over: Partial<TdMeasurements> = {}): TdMeasurements {
  return {
    mrTd: new Uint8Array(48).fill(7),
    rtMr0: new Uint8Array(48),
    rtMr1: new Uint8Array(48),
    rtMr2: new Uint8Array(48),
    rtMr3: BOOT.rtmr3,
    reportData: new Uint8Array(64),
    debug: false,
    ...over,
  }
}

/**
 * Stub DCAP: genuine TDX, current TCB. It reflects the quote bytes back as report_data, so a
 * test can mint a quote whose report_data satisfies the node binding or the provider claims
 * binding just by choice of the quote bytes. Real DCAP reads report_data from the signed
 * quote; here the quote is the 64-byte report_data.
 */
const okVerify: VerifyQuoteFn = async (quote) => ({
  status: 'UpToDate',
  td: td({ reportData: quote.length === 64 ? new Uint8Array(quote) : new Uint8Array(64) }),
})

/** A node quote bound to (nonce, PEER, BINDING). It satisfies the node binding check under okVerify. */
const boundNodeQuote = (nonce: Uint8Array): Uint8Array => new Uint8Array(computeReportData(nonce, PEER, BINDING))
/** Node evidence from the approved dstack build, bound to (nonce, PEER, BINDING). */
const nodeQuoteEvidence = (nonce: Uint8Array): Uint8Array =>
  encodeTeeTdxEvidence(boundNodeQuote(nonce), undefined, undefined, { eventLog: BOOT.eventLog, appCompose: APP })
/** A 64-byte provider report_data with a 32-byte commitment in [0:32]. */
const rd64 = (commitment: Uint8Array): Uint8Array => {
  const out = new Uint8Array(64)
  out.set(commitment.subarray(0, 32), 0)
  return out
}

const ok200 = (body: Uint8Array): SellerResponse => ({ statusCode: 200, headers: {}, body })

/** seller-bound signature over the evidence bundle, as the prover produces it. */
async function signBundle(nonce: Uint8Array, bundle: Record<string, Uint8Array>, signer = sign): Promise<Uint8Array> {
  return signer(sellerBoundPreimage(nonce, bundleDigest(bundle), PEER))
}

/** Minimal required bundle: the node quote bound to nonce and peer, plus a seller-bound signature over it. */
async function nodeEvidence(nonce: Uint8Array, signer = sign): Promise<Uint8Array> {
  const bundle = { 'seller-node-tee-genuine': nodeQuoteEvidence(nonce) }
  return encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle, signer) })
}

/** Full bundle: bound node quote, provider quote, and one seller-bound signature that covers both. */
async function fullBundleEvidence(nonce: Uint8Array, signer = sign, providerOrigin: string | null = 'https://upstream.example'): Promise<Uint8Array> {
  const bundle = {
    'seller-node-tee-genuine': nodeQuoteEvidence(nonce),
    // The reference compose's one upstream is https://upstream.example.
    'seller-provider-tee-genuine': encodeTeeTdxEvidence(randomBytes(64), undefined, undefined, providerOrigin ? { origin: providerOrigin } : undefined),
  }
  return encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle, signer) })
}

function makeCtx(
  responder: (nonce: Uint8Array, caps: string[]) => SellerResponse | Promise<SellerResponse>,
  peerId = PEER,
): { ctx: VerifyContext; seen: { req?: SellerRequest; nonce?: Uint8Array; caps?: string[]; bindChannel?: boolean } } {
  const seen: { req?: SellerRequest; nonce?: Uint8Array; caps?: string[]; bindChannel?: boolean } = {}
  const ctx: VerifyContext = {
    peerId,
    verifierId: VERIFIER_ID,
    attestPath: ATTEST_PATH,
    fetchFromSeller: async (req) => {
      const { nonce, caps, bindChannel } = decodeAttestRequest(req.body ?? new Uint8Array())
      seen.req = req
      seen.nonce = nonce
      seen.caps = caps
      seen.bindChannel = bindChannel
      return { channelBinding: BINDING, ...(await responder(nonce, caps)) }
    },
  }
  return { ctx, seen }
}

const findClaim = (r: { claims: { claim: string; ok: boolean; detail?: string }[] }, id: string) =>
  r.claims.find((c) => c.claim === id)

it('both halves report the package version', async () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  expect([verifierPlugin.version, prover.version]).toEqual([version, version])
})

describe('runVerify — request shape', () => {
  it('POSTs the reserved path with a 32-byte nonce and the full cap menu', async () => {
    const { ctx, seen } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
    await runVerify(ctx, okVerify)
    expect(seen.req?.method).toBe('POST')
    expect(seen.req?.path).toBe(ATTEST_PATH)
    expect(seen.req?.headers?.['content-type']).toBe('application/json')
    expect(seen.nonce?.length).toBe(32)
    expect(seen.bindChannel).toBe(true)
    expect(seen.caps).toEqual(
      expect.arrayContaining([
        'seller-node-tee-genuine',
        'seller-provider-tee-genuine',
        'seller-bound',
        'seller-provider-measured-image',
        'seller-provider-gpu-cc',
        'seller-provider-claims',
      ]),
    )
  })
})

describe('runVerify — happy path (one claim per capability)', () => {
  it('passes on node tee + seller-bound; reports provider tee + measured-image', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await fullBundleEvidence(nonce)))
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(true)
    expect(findClaim(r, NODE)?.ok).toBe(true)
    expect(findClaim(r, BOUND)?.ok).toBe(true)
    // provider tee is present and genuine, but informational. It is not in the required set.
    expect(findClaim(r, PROVIDER)?.ok).toBe(true)
    // measured-image derives from the provider quote, which runs no image on the built-in list.
    expect(findClaim(r, MEASURED)?.ok).toBe(false)
    expect(findClaim(r, MEASURED)?.detail).toMatch(/matches no approved measurement/)
  })

  it('fails the provider tee when the attested provider is not where the seller sends prompts', async () => {
    // Fetched from another host, or by an older prover that doesn't report where.
    for (const origin of ['https://other.example', null]) {
      const { ctx } = makeCtx(async (nonce) => ok200(await fullBundleEvidence(nonce, sign, origin)))
      const r = await runVerify(ctx, okVerify)
      // The node still passes: what the seller can see is unchanged. Only the provider claim fails.
      expect(r.ok).toBe(true)
      expect(findClaim(r, NODE)?.ok).toBe(true)
      expect(findClaim(r, PROVIDER)).toMatchObject({ ok: false, detail: expect.stringMatching(/sends prompts to https:\/\/upstream\.example, not to the attested provider/) })
    }
  })
})

describe('runVerify — provider claims (one ClaimResult per sub-claim)', () => {
  const CLAIMS_PARENT = claimId(PROVIDER_CLAIMS_CAP_ID)
  // Values only. The claim definitions (meaning, validator, required proof) are frozen in the SDK.
  const claimsDoc = new TextEncoder().encode(JSON.stringify({
    version: 1,
    claims: {
      'model-id': 'llama-3.1-70b',
      'serving-image-digest': `sha256:${'a'.repeat(64)}`,
    },
  }))

  it('reports each provider claim individually; tdx-quote claims verify against the provider quote', async () => {
    const { ctx } = makeCtx(async (nonce) => {
      // Provider quote commits to the claims doc in report_data[0:32] = claimsReportData(nonce, docBytes).
      const bundle = {
        'seller-node-tee-genuine': nodeQuoteEvidence(nonce),
        'seller-provider-tee-genuine': encodeTeeTdxEvidence(rd64(claimsReportData(nonce, claimsDoc))),
        [PROVIDER_CLAIMS_CAP_ID]: claimsDoc,
      }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(true)
    // The quote binds the whole document, so both claims report as TEE-attested.
    expect(findClaim(r, `${CLAIMS_PARENT}/model-id`)?.ok).toBe(true)
    expect(findClaim(r, `${CLAIMS_PARENT}/model-id`)?.detail).toMatch(/attested by provider TEE/)
    expect(findClaim(r, `${CLAIMS_PARENT}/serving-image-digest`)?.ok).toBe(true)
    expect(findClaim(r, `${CLAIMS_PARENT}/serving-image-digest`)?.detail).toMatch(/attested by provider TEE/)
    // seller-bound covers the claims doc as part of the whole bundle.
    expect(findClaim(r, BOUND)?.ok).toBe(true)
  })

  it('claims are informational: a failing quote-required sub-claim never gates the overall verdict', async () => {
    const { ctx } = makeCtx(async (nonce) => {
      // No provider quote this round, so the tdx-quote-required claim has nothing to bind to.
      const bundle = {
        'seller-node-tee-genuine': nodeQuoteEvidence(nonce),
        [PROVIDER_CLAIMS_CAP_ID]: claimsDoc,
      }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(true)
    expect(findClaim(r, `${CLAIMS_PARENT}/model-id`)?.ok).toBe(true)
    expect(findClaim(r, `${CLAIMS_PARENT}/model-id`)?.detail).toMatch(/provider-asserted only, NOT independently verified/)
    expect(findClaim(r, `${CLAIMS_PARENT}/serving-image-digest`)?.ok).toBe(false)
    expect(findClaim(r, `${CLAIMS_PARENT}/serving-image-digest`)?.detail).toMatch(/no verified provider TDX quote/)
  })
})

describe('runVerify — measured-image policy from env', () => {
  const MRTD = '07'.repeat(48) // matches the stub provider quote td.mrTd below

  it('passes measured-image when an approved measurement is supplied via env', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await fullBundleEvidence(nonce)))
    // Provider quote MRTD = 0x07*48 so the allow-list matches. Other caps use okVerify defaults.
    const mrtdVerify: VerifyQuoteFn = async (quote) => ({
      status: 'UpToDate',
      td: td({ mrTd: new Uint8Array(48).fill(7), reportData: quote.length === 64 ? new Uint8Array(quote) : new Uint8Array(64) }),
    })
    process.env['ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY'] = JSON.stringify({ approvedMeasurements: [{ mrtd: MRTD }] })
    try {
      const r = await runVerify(ctx, mrtdVerify)
      expect(findClaim(r, MEASURED)?.ok).toBe(true)
      expect(findClaim(r, MEASURED)?.detail).toMatch(/measurements match an approved image/)
    } finally {
      delete process.env['ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY']
    }
  })

  it('reports measured-image ok:false for an image not on the built-in list, with no policy configured', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await fullBundleEvidence(nonce)))
    const r = await runVerify(ctx, okVerify)
    expect(findClaim(r, MEASURED)?.ok).toBe(false)
    expect(findClaim(r, MEASURED)?.detail).toMatch(/matches no approved measurement/)
  })
})

describe('runVerify — typed TEE facts', () => {
  const POLICY = 'ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY'
  /** The stub provider's image with every register named; its RTMR3 is the seller node's own. */
  const fullEntry = (app = APP) => ({ mrtd: '07'.repeat(48), rtmr0: '00'.repeat(48), rtmr1: '00'.repeat(48), rtmr2: '00'.repeat(48), rtmr3: Buffer.from(bootEvents(app).rtmr3).toString('hex') })
  const MEASURED_POLICY = JSON.stringify({ approvedMeasurements: [fullEntry()] })
  /** The tier a buyer's node gives the seller for this result. */
  const tierOf = (result: VerifyResult, options: Parameters<typeof classifyTeeEvidence>[1] = {}) => {
    const facts = parseAttestedTeeFacts(result.metadata?.['teeFacts'])
    const sellerConfig = parseAttestedSellerConfig(result.metadata?.['sellerConfig'])
    const now = Date.now()
    return classifyTeeEvidence({
      peerId: PEER, verifierId: VERIFIER_ID, fingerprint: 'f', checkedAt: now, expiresAt: now + 60_000, sellerNodeVerified: result.ok, claims: result.claims,
      ...(facts ? { teeFacts: facts } : {}), ...(sellerConfig ? { sellerConfig } : {}),
    }, options).tier
  }
  const PUBKEY = 'cHVia2V5'
  const HASH = '07'.repeat(48)
  const GPU = 'seller-provider-gpu-cc'
  afterEach(() => { delete process.env[POLICY]; delete process.env['ANTSEED_VERIFIER_GPU_MODE'] })

  /** A round whose provider quote is bound to it (or not), fetched from `origin`. */
  async function round({ bound = true, wrongKey = false, origin = 'https://upstream.example', gpu = false, app = APP }: { bound?: boolean; wrongKey?: boolean; origin?: string; gpu?: boolean; app?: string } = {}) {
    const boot = bootEvents(app)
    const verify: VerifyQuoteFn = async (quote) => ({ status: 'UpToDate', td: td({ rtMr3: boot.rtmr3, reportData: new Uint8Array(quote) }) })
    const { ctx } = makeCtx(async (nonce) => {
      const scheme = 'nonce-pubkey-sha256-v1'
      const bundle = {
        'seller-node-tee-genuine': encodeTeeTdxEvidence(boundNodeQuote(nonce), undefined, undefined, { eventLog: boot.eventLog, appCompose: app }),
        'seller-provider-tee-genuine': encodeTeeTdxEvidence(
          noncePubkeySha256V1.build(nonce, { e2ePubkey: PUBKEY }), undefined,
          bound ? { scheme, ingredients: { e2ePubkey: wrongKey ? 'b3RoZXI=' : PUBKEY } } : undefined, { origin }),
        ...(gpu ? { [GPU]: new TextEncoder().encode('{}') } : {}),
      }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    const result = await runVerify(ctx, verify)
    return { result, facts: result.metadata?.['teeFacts'] }
  }

  it('proves the provider of a seller with another upstream, but never the seller as a whole', async () => {
    const provider = (baseUrl: string, service: string) => ({ plugin: 'openai', baseUrl, apiKeyEnv: 'OPENAI_API_KEY', services: { [service]: {} } })
    const app = appCompose(withSellerConfigContent(referenceCompose(), JSON.stringify({ seller: { providers: {
      attested: provider('https://upstream.example', 'model-a'), lab: provider('https://api.openai.com', 'model-b'),
    } } })))
    process.env[POLICY] = JSON.stringify({ approvedMeasurements: [fullEntry(app), fullEntry()] })
    const { result, facts } = await round({ app })
    expect(result.ok, JSON.stringify(result.claims)).toBe(true)
    expect(findClaim(result, PROVIDER)).toMatchObject({ ok: true, detail: expect.stringMatching(/covers only prompts sent to https:\/\/upstream\.example/) })
    expect(facts).toMatchObject({ providerTeeVerified: true, providerMeasured: true, providerOrigin: 'https://upstream.example' })
    // An origin the measured config doesn't name proves nothing, however many it does name.
    const elsewhere = await round({ app, origin: 'https://other.example' })
    expect(findClaim(elsewhere.result, PROVIDER)?.ok).toBe(false)
    expect(elsewhere.facts).toMatchObject({ providerTeeVerified: false, providerMeasured: false })
    // A buyer that requires the provider's proof reads one verdict for every model of the seller.
    try {
      for (const cap of ['seller-provider-tee-genuine', 'seller-provider-measured-image']) {
        process.env['ANTSEED_VERIFIER_REQUIRED_CAPS'] = `${cap},seller-bound`
        expect((await round({ app })).result.ok, cap).toBe(false)
        expect((await round()).result.ok, cap).toBe(true)
      }
    } finally {
      delete process.env['ANTSEED_VERIFIER_REQUIRED_CAPS']
    }
  })

  it('reports a measured provider quote bound to this round, with its origin', async () => {
    process.env[POLICY] = MEASURED_POLICY
    const { result, facts } = await round()
    expect(findClaim(result, MEASURED)?.ok).toBe(true)
    expect(facts).toStrictEqual({
      schemaVersion: 1, nodeVerified: true, providerTeeVerified: true, providerFreshnessBound: true,
      providerMeasured: true, providerGpuCcStatus: 'absent', providerOrigin: 'https://upstream.example',
    })
    expect(parseAttestedTeeFacts(facts)).toStrictEqual(facts)
  })

  it('never reports an unbound provider quote as fresh or measured, although both claims pass', async () => {
    process.env[POLICY] = MEASURED_POLICY
    const { result, facts } = await round({ bound: false })
    expect(findClaim(result, PROVIDER)?.ok).toBe(true)
    expect(findClaim(result, MEASURED)?.ok).toBe(true)
    expect(facts).toMatchObject({ providerTeeVerified: true, providerFreshnessBound: false, providerMeasured: false })
  })

  it('reports nothing of a provider quote that fails its binding or comes from another host', async () => {
    process.env[POLICY] = MEASURED_POLICY
    for (const options of [{ wrongKey: true }, { origin: 'https://other.example' }]) {
      const { result, facts } = await round(options)
      expect(findClaim(result, PROVIDER)?.ok).toBe(false)
      expect(facts).toStrictEqual({
        schemaVersion: 1, nodeVerified: true, providerTeeVerified: false, providerFreshnessBound: false,
        providerMeasured: false, providerGpuCcStatus: 'absent',
      })
    }
  })

  it('is fresh but not measured when its image is not on the built-in list', async () => {
    expect((await round()).facts).toMatchObject({ providerFreshnessBound: true, providerMeasured: false })
  })

  it('reports GPU evidence that did not verify as failed, not absent', async () => {
    process.env['ANTSEED_VERIFIER_GPU_MODE'] = 'local'
    const { result, facts } = await round({ gpu: true })
    expect(findClaim(result, claimId(GPU))?.ok).toBe(false)
    expect(facts).toMatchObject({ providerGpuCcStatus: 'failed' })
  })

  it.each([
    ['invalid JSON', '{'],
    ['a repeated key', `{"approvedMeasurements":[],"approved\\u004deasurements":[{"mrtd":"${'07'.repeat(48)}"}]}`],
    ['not an object', '[]'],
    ['a wrong shape', '{"approvedMeasurements":{"mrtd":"07"}}'],
    ['a wrong entry', '{"approvedMeasurements":[{"mrtd":7}]}'],
    ['an unreadable file', '@/nonexistent/policy.json'],
    ['no fields', '{}'],
    ['a misspelled list', `{"approvedMeasurement":[{"mrtd":"${HASH}"}]}`],
    ['a field beside the list', `{"approvedMeasurements":[{"mrtd":"${HASH}"}],"approvedImages":[]}`],
    ['an empty entry', '{"approvedMeasurements":[{}]}'],
    ['an empty measurement', '{"approvedMeasurements":[{"mrtd":""}]}'],
    ['a measurement that is not hex', `{"approvedMeasurements":[{"mrtd":"${'zz'.repeat(48)}"}]}`],
    ['a measurement that is too short', `{"approvedMeasurements":[{"mrtd":"${'07'.repeat(47)}"}]}`],
    ['a measurement that is too long', `{"approvedMeasurements":[{"mrtd":"${HASH}\\n"}]}`],
    ['a misspelled register', `{"approvedMeasurements":[{"mrtd":"${HASH}","rtmr":"${HASH}"}]}`],
    ['one bad entry after a good one', `{"approvedMeasurements":[{"mrtd":"${HASH}"},{"mrtd":"${HASH}","rtmr1":"0x07"}]}`],
  ])('fails closed on a configured policy with %s', async (_label, policy) => {
    process.env[POLICY] = policy
    const { result, facts } = await round()
    expect(findClaim(result, MEASURED)).toMatchObject({ ok: false, detail: expect.stringMatching(/malformed measured-image policy/) })
    expect(facts).toMatchObject({ malformedPolicy: true, providerMeasured: false })
    // Also when there is no provider quote to measure.
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
    const nodeOnly = await runVerify(ctx, okVerify)
    expect(findClaim(nodeOnly, MEASURED)?.detail).toMatch(/malformed measured-image policy/)
    expect(nodeOnly.metadata?.['teeFacts']).toMatchObject({ malformedPolicy: true })
  })

  it('takes an empty list as one that approves no image: no Private, and Sealed as before', async () => {
    process.env[POLICY] = '{"approvedMeasurements":[]}'
    const { result, facts } = await round()
    expect(findClaim(result, MEASURED)).toMatchObject({ ok: false, detail: 'no approved measurement set configured' })
    expect(facts).toMatchObject({ providerMeasured: false })
    expect(facts).not.toHaveProperty('malformedPolicy')
    expect(tierOf(result)).toBe('none')
    // An upstream this buyer approves itself: the empty list says nothing against it.
    expect(tierOf(result, { policy: { ...DEFAULT_TEE_UPSTREAM_POLICY, extraApprovedOrigins: ['https://upstream.example'] } })).toBe('sealed')
  })

  it('gives Private only for a policy that names the provider\'s workload, though the claim passes without', async () => {
    const { rtmr3: _workload, ...boot } = fullEntry()
    const earned: Record<string, unknown> = {}
    for (const [name, entry] of Object.entries({ mrtd: { mrtd: HASH }, 'all but the workload': boot, full: fullEntry() })) {
      process.env[POLICY] = JSON.stringify({ approvedMeasurements: [entry] })
      const { result, facts } = await round()
      earned[name] = [findClaim(result, MEASURED)?.ok, (facts as { providerMeasured: boolean }).providerMeasured, tierOf(result)]
    }
    expect(earned).toEqual({ mrtd: [true, false, 'none'], 'all but the workload': [true, false, 'none'], full: [true, true, 'private'] })
  })

  it('gives no Private for a provider whose configured GPU evidence the seller could not collect', async () => {
    process.env[POLICY] = MEASURED_POLICY
    const env = {
      ANTSEED_TEE_PEER_ID: PEER, ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL: 'https://upstream.example/att/{nonce}',
      ANTSEED_VERIFIER_PROVIDER_BINDING_SCHEME: 'nonce-pubkey-sha256-v1', ANTSEED_VERIFIER_PROVIDER_BINDING_PUBKEY_FIELD: 'pk',
    }
    Object.assign(process.env, env)
    const earned: Record<string, unknown> = {}
    try {
      const timeout = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') }
      for (const [name, field, second] of [['a timeout', 'gpu', timeout], ['a missing field', 'gpu', null], ['none configured', '', null]] as const) {
        process.env['ANTSEED_VERIFIER_PROVIDER_GPU_FIELD'] = field
        const { ctx } = makeCtx(async (nonce, caps) => {
          const answer = async () => Response.json({ quote: Buffer.from(noncePubkeySha256V1.build(nonce, { e2ePubkey: PUBKEY })).toString('base64'), pk: PUBKEY })
          let asked = 0
          vi.stubGlobal('fetch', async () => (asked++ === 0 || !second ? answer() : second()))
          // The real prover's provider evidence, beside the node quote only a TEE can give.
          const sent = await prover.prove({ method: 'POST', path: ATTEST_PATH, headers: {}, body: encodeAttestRequest(nonce, caps.filter((cap) => cap.startsWith('seller-provider'))) })
          const bundle = { ...decodeAttestResponse(sent.body), 'seller-node-tee-genuine': nodeQuoteEvidence(nonce) }
          return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
        })
        const result = await runVerify(ctx, okVerify)
        expect(result.ok, `${name}: ${JSON.stringify(result.claims)}`).toBe(true)
        earned[name] = [(result.metadata?.['teeFacts'] as { providerGpuCcStatus: string }).providerGpuCcStatus, tierOf(result)]
      }
    } finally {
      vi.unstubAllGlobals()
      for (const key of [...Object.keys(env), 'ANTSEED_VERIFIER_PROVIDER_GPU_FIELD']) delete process.env[key]
    }
    expect(earned).toEqual({ 'a timeout': ['failed', 'none'], 'a missing field': ['failed', 'none'], 'none configured': ['absent', 'private'] })
  })

  it('treats a blank policy as none', async () => {
    process.env[POLICY] = '  '
    const { result, facts } = await round()
    expect(findClaim(result, MEASURED)?.detail).toMatch(/matches no approved measurement/)
    expect(facts).not.toHaveProperty('malformedPolicy')
  })
})

describe('runVerify — required caps gate ok (all return ok:false, never throw)', () => {
  it('fails overall when the node tee TCB is unacceptable', async () => {
    const outOfDate: VerifyQuoteFn = async () => ({ status: 'OutOfDate', td: td() })
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
    const r = await runVerify(ctx, outOfDate)
    expect(r.ok).toBe(false)
    expect(findClaim(r, NODE)?.ok).toBe(false)
    expect(findClaim(r, NODE)?.detail).toMatch(/TCB status not acceptable/)
    // seller-bound is independent of the quote TCB, so it still passes.
    expect(findClaim(r, BOUND)?.ok).toBe(true)
    expect(r.metadata).toBeUndefined()
  })

  it('fails overall when seller-bound is signed by the wrong key', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce, signerFromPrivateKey('04'.repeat(32)))))
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(false)
    expect(findClaim(r, NODE)?.ok).toBe(true)
    expect(findClaim(r, BOUND)?.ok).toBe(false)
    expect(findClaim(r, BOUND)?.detail).toMatch(/does not match peer/)
  })

  it('fails when the seller omits all evidence', async () => {
    const { ctx } = makeCtx(() => ok200(encodeAttestResponse({})))
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(false)
    expect(findClaim(r, NODE)?.ok).toBe(false)
    expect(findClaim(r, BOUND)?.ok).toBe(false)
  })

  it('fails closed when a required cap (node tee) evidence is missing', async () => {
    // The seller returns only the provider quote and a valid seller-bound over it, but node tee is required.
    const { ctx } = makeCtx(async (nonce) => {
      const bundle = { 'seller-provider-tee-genuine': encodeTeeTdxEvidence(randomBytes(64)) }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(false)
    expect(findClaim(r, NODE)?.ok).toBe(false)
    expect(findClaim(r, NODE)?.detail).toMatch(/no TDX quote/)
    // Non-required caps are fine. The overall verdict still fails on the missing required node cap.
    expect(findClaim(r, PROVIDER)?.ok).toBe(true)
    expect(findClaim(r, BOUND)?.ok).toBe(true)
    expect(r.metadata).toBeUndefined()
  })

  it('fails when DCAP verification throws', async () => {
    const throwing: VerifyQuoteFn = async () => { throw new Error('bad signature') }
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
    const r = await runVerify(ctx, throwing)
    expect(r.ok).toBe(false)
    expect(findClaim(r, NODE)?.detail).toMatch(/quote verification failed: bad signature/)
  })
})

describe('runVerify — buyer-configurable required caps (ANTSEED_VERIFIER_REQUIRED_CAPS)', () => {
  /** A provider-only bundle: genuine provider quote and a seller-bound signature over it, with no node tee. */
  const providerOnly = (nonce: Uint8Array) => (async () => {
    const bundle = { 'seller-provider-tee-genuine': encodeTeeTdxEvidence(randomBytes(64)) }
    return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
  })()

  it('enforces provider-tee: passes on provider quote + seller-bound even when the node tee is absent', async () => {
    const { ctx } = makeCtx((nonce) => providerOnly(nonce))
    process.env['ANTSEED_VERIFIER_REQUIRED_CAPS'] = 'seller-provider-tee-genuine,seller-bound'
    try {
      const r = await runVerify(ctx, okVerify)
      expect(r.ok).toBe(true)
      expect(findClaim(r, PROVIDER)?.ok).toBe(true)
      expect(findClaim(r, BOUND)?.ok).toBe(true)
    } finally {
      delete process.env['ANTSEED_VERIFIER_REQUIRED_CAPS']
    }
  })

  it('enforces provider-tee: fails closed when the provider quote is absent', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
    process.env['ANTSEED_VERIFIER_REQUIRED_CAPS'] = 'seller-provider-tee-genuine,seller-bound'
    try {
      const r = await runVerify(ctx, okVerify)
      expect(r.ok).toBe(false)
      expect(findClaim(r, PROVIDER)?.ok).toBe(false)
      expect(findClaim(r, PROVIDER)?.detail).toMatch(/no TDX quote/)
    } finally {
      delete process.env['ANTSEED_VERIFIER_REQUIRED_CAPS']
    }
  })

  it('defaults to node-tee + seller-bound when unset: a provider-only bundle fails', async () => {
    const { ctx } = makeCtx((nonce) => providerOnly(nonce))
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(false)
    expect(findClaim(r, NODE)?.ok).toBe(false)
  })
})

describe('runVerify — transport failures fail every required cap', () => {
  const onlyRequired = (r: { claims: { claim: string }[] }) =>
    r.claims.map((c) => c.claim).sort()

  it('fails on a non-200 attestation response', async () => {
    const { ctx } = makeCtx(() => ({ statusCode: 402, headers: {}, body: new Uint8Array() }))
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(false)
    expect(r.claims.every((c) => !c.ok)).toBe(true)
    expect(r.claims[0]?.detail).toMatch(/HTTP 402/)
    expect(onlyRequired(r)).toEqual([BOUND, NODE].sort())
    expect(r.metadata).toBeUndefined()
  })

  it('marks an unreachable seller as transient, but not an answer of its prover', async () => {
    for (const [statusCode, metadata] of [[502, { transient: true }], [503, { transient: true }], [504, { transient: true }], [500, undefined], [404, undefined]] as const) {
      const { ctx } = makeCtx(() => ({ statusCode, headers: {}, body: new Uint8Array() }))
      const r = await runVerify(ctx, okVerify)
      expect(r.ok).toBe(false)
      expect(r.claims.every((c) => !c.ok)).toBe(true)
      expect(r.metadata, String(statusCode)).toEqual(metadata)
    }
  })

  it('fails on a malformed (non-JSON) response body', async () => {
    const { ctx } = makeCtx(() => ok200(new TextEncoder().encode('not json')))
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(false)
    expect(r.claims[0]?.detail).toMatch(/malformed attestation response/)
  })

  it('fails on an invalid peer id', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)), 'not-a-peer')
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(false)
    expect(r.claims[0]?.detail).toMatch(/invalid peerId/)
  })

  it('fails when fetchFromSeller rejects', async () => {
    const ctx: VerifyContext = {
      peerId: PEER,
      verifierId: VERIFIER_ID,
      attestPath: ATTEST_PATH,
      fetchFromSeller: async () => { throw new Error('peer unreachable') },
    }
    const r = await runVerify(ctx, okVerify)
    expect(r.ok).toBe(false)
    expect(r.claims[0]?.detail).toMatch(/attestation request failed: peer unreachable/)
    expect(r.metadata).toEqual({ transient: true })
  })
})

describe('runVerify — attested sellerConfig metadata', () => {
  /** The facts of a verified node that brought no provider evidence. */
  const teeFacts = {
    schemaVersion: 1, nodeVerified: true, providerTeeVerified: false, providerFreshnessBound: false,
    providerMeasured: false, providerGpuCcStatus: 'absent',
  }

  const sampleConfig = JSON.stringify({
    seller: {
      providers: {
        primary: {
          plugin: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKeyEnv: 'OPENAI_API_KEY',
          services: { 'model-a': { upstreamModel: 'vendor/model-a' } },
        },
      },
    },
  })

  /** What is returned for sampleConfig: the fixed list of fields, and addresses as their origin only. */
  const returnedConfig = (upstreamModel = 'vendor/model-a') => JSON.stringify({
    seller: { providers: { primary: { plugin: 'openai', baseUrl: 'https://api.example.com', services: { 'model-a': { upstreamModel } } } } },
  })

  /** Every copy handed out must be one the buyer's parser accepts unchanged. */
  function acceptedByParser(res: Awaited<ReturnType<typeof runVerify>>) {
    const copy = res.metadata?.['sellerConfig']
    if (copy !== undefined) expect(parseAttestedSellerConfig(copy)).toStrictEqual(copy)
    return res
  }

  async function runDstackWith(configJson: string, bodyInject?: string) {
    const compose = withSellerConfigContent(referenceCompose(), configJson)
    if (bodyInject !== undefined) {
      compose['services']['seller']['environment']['OPENAI_BODY_INJECT_JSON'] = bodyInject
    }
    const app = appCompose(compose)
    const boot = bootEvents(app)
    const verify: VerifyQuoteFn = async (quote) => ({
      status: 'UpToDate',
      td: td({ rtMr3: boot.rtmr3, reportData: quote.length === 64 ? new Uint8Array(quote) : new Uint8Array(64) }),
    })
    const { ctx } = makeCtx(async (nonce) => {
      const bundle = {
        'seller-node-tee-genuine': encodeTeeTdxEvidence(boundNodeQuote(nonce), undefined, undefined, {
          eventLog: boot.eventLog,
          appCompose: app,
        }),
      }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    return acceptedByParser(await runVerify(ctx, verify))
  }

  async function runConfidentialSpaceWith(configJson: string, bodyInject?: string, gzipped = false) {
    const verifyToken: VerifyConfidentialSpaceTokenFn = async (token) => JSON.parse(token)
    const { ctx } = makeCtx(async (nonce) => {
      const roundNonce = confidentialSpaceNonce(computeReportData(nonce, PEER, BINDING))
      const tokenPayload = {
        iss: CS_ISSUER,
        aud: CS_AUDIENCE,
        eat_nonce: [roundNonce],
        hwmodel: 'GCP_INTEL_TDX',
        swname: 'CONFIDENTIAL_SPACE',
        dbgstat: 'disabled-since-boot',
        secboot: true,
        tdx: { gcp_attester_tcb_status: 'UpToDate' },
        submods: {
          confidential_space: { support_attributes: ['STABLE'] },
          container: {
            image_digest: TEST_IMAGE.digest,
            env_override: {
              ANTSEED_TEE_PEER_ID: PEER,
              ...(gzipped
                ? { [CS_SELLER_CONFIG_GZ_ENV]: gzipSync(configJson).toString('base64') }
                : { [CS_SELLER_CONFIG_ENV]: configJson }),
              [CS_SECRETS_ENV]: JSON.stringify({
                audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/attestation',
                secrets: {
                  ANTSEED_IDENTITY_HEX: 'projects/1/secrets/identity/versions/1',
                  OPENAI_API_KEY: 'projects/1/secrets/openai/versions/latest',
                },
              }),
              ...(bodyInject !== undefined ? { OPENAI_BODY_INJECT_JSON: bodyInject } : {}),
            },
          },
        },
      }
      const bundle = {
        'seller-node-tee-genuine': encodeConfidentialSpaceEvidence(JSON.stringify(tokenPayload)),
      }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    return acceptedByParser(await runVerify(ctx, okVerify, verifyToken))
  }

  it.each([
    { label: 'unset', bodyInject: undefined },
    { label: 'set', bodyInject: '{"custom_flag":true}' },
  ])('emits metadata.sellerConfig for passing dstack and Confidential Space nodes (bodyInject $label) and round-trips through parseAttestedSellerConfig', async ({ bodyInject }) => {
    const dstackRes = await runDstackWith(sampleConfig, bodyInject)
    expect(dstackRes.ok).toBe(true)
    expect(dstackRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'dstack',
        configJson: returnedConfig(),
        ...(bodyInject !== undefined ? { bodyInject } : {}),
      },
      teeFacts,
    })
    expect(parseAttestedSellerConfig(dstackRes.metadata?.['sellerConfig'])).toStrictEqual(dstackRes.metadata?.['sellerConfig'])

    const csRes = await runConfidentialSpaceWith(sampleConfig, bodyInject)
    expect(csRes.ok).toBe(true)
    expect(csRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'confidential-space',
        configJson: returnedConfig(),
        ...(bodyInject !== undefined ? { bodyInject } : {}),
      },
      teeFacts,
    })
    expect(parseAttestedSellerConfig(csRes.metadata?.['sellerConfig'])).toStrictEqual(csRes.metadata?.['sellerConfig'])
  })

  it.each([
    { platform: 'dstack', run: runDstackWith },
    { platform: 'confidential-space', run: runConfidentialSpaceWith },
  ])('returns only a fixed list of fields of the $platform config', async ({ platform, run }) => {
    const hidden = { unknownField: 'example-secret' }
    const alerts = {
      telegram: { botTokenEnv: 'ANTSEED_ALERTS_TELEGRAM_TOKEN', chatId: 'example-secret' },
      webhook: { url: 'https://hooks.example.com/example-secret' },
    }
    const complete = {
      identity: { displayName: 'example-secret', ...hidden },
      network: hidden,
      telemetry: hidden,
      payments: { ...hidden, crypto: { chainId: 'base-mainnet', rpcUrl: 'https://rpc.example.com/example-secret', ...hidden } },
      seller: {
        alerts,
        maxConcurrentBuyers: 5,
        healthCheck: hidden,
        providers: {
          primary: {
            plugin: '@antseed/provider-openai',
            baseUrl: 'https://api.example.com/example-secret/v1?key=example-secret#example-secret',
            apiKeyEnv: 'OPENAI_API_KEY',
            pathRewrite: { '/v1/chat/completions': '/example-secret' },
            defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, ...hidden },
            fallbackUpstreams: [
              {
                baseUrl: 'https://fallback.example.com:8443/example-secret?key=example-secret',
                apiKeyEnv: 'OPENAI_API_KEY',
                pathRewrite: { '/v1/chat/completions': '/example-secret' },
                services: { 'model-a': { upstreamModel: 'fallback/model-a', ...hidden }, 'model-b': {}, 'model-d': null, 'model-e': 'example-secret' },
              },
              { baseUrl: 'https://all.example.com' },
            ],
            services: {
              'model-a': {
                upstreamModel: 'vendor/model-a',
                imageEditModel: 'vendor/model-a-edit',
                extraProtocols: ['openai-responses', 'example-secret', hidden, 'anthropic-messages'],
                enabled: false,
                pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
                capabilities: hidden,
                ...hidden,
              },
              'model-b': { upstreamModel: hidden, imageEditModel: ['example-secret'], extraProtocols: 'example-secret', enabled: 'example-secret' },
              'model-c': 'example-secret',
            },
          },
          claude: { plugin: 'anthropic' },
        },
      },
    }
    const returned = { seller: { providers: {
      primary: {
        plugin: '@antseed/provider-openai',
        baseUrl: 'https://api.example.com',
        fallbackUpstreams: [
          { baseUrl: 'https://fallback.example.com:8443', services: { 'model-a': { upstreamModel: 'fallback/model-a' }, 'model-b': {}, 'model-d': {}, 'model-e': {} } },
          { baseUrl: 'https://all.example.com' },
        ],
        services: {
          'model-a': {
            upstreamModel: 'vendor/model-a',
            imageEditModel: 'vendor/model-a-edit',
            extraProtocols: ['openai-responses', 'anthropic-messages'],
            enabled: false,
          },
          'model-b': {},
        },
      },
      claude: { plugin: 'anthropic' },
    } } }

    const res = await run(JSON.stringify(complete, null, 2), '{"custom_flag":true}')
    expect(findClaim(res, NODE)).toMatchObject({ ok: true })
    expect(res.ok).toBe(true)
    const { configJson, ...others } = res.metadata?.['sellerConfig'] as { configJson: string }
    expect(JSON.parse(configJson)).toStrictEqual(returned)
    expect(others).toStrictEqual({ platform, bodyInject: '{"custom_flag":true}' })
    expect(JSON.stringify(res)).not.toMatch(/example-secret|OPENAI_API_KEY|ALERTS_TELEGRAM/)

    // Text that the seller could read another way than this check is refused, and so is absurd nesting.
    const repeated = `{"seller":${JSON.stringify({ alerts, providers: hidden })},${JSON.stringify(complete).slice(1)}`
    const nested = `${sampleConfig.slice(0, -1)},"telemetry":{"extra":${'['.repeat(100_000)}${']'.repeat(100_000)}}}`
    for (const [config, reason] of [[repeated, /repeats the key "seller"/], [nested, /nested more than 64 levels/]] as const) {
      const ambiguous = await run(config)
      expect(ambiguous.ok).toBe(false)
      expect(findClaim(ambiguous, NODE)?.detail).toMatch(reason)
      expect(ambiguous.metadata).toBeUndefined()
    }

    // The settings that are not returned are still checked: a config that breaks a rule there is refused.
    const badToken = { ...alerts, telegram: { ...alerts.telegram, botTokenEnv: 'OPENAI_API_KEY' } }
    const refused = await run(JSON.stringify({ ...complete, seller: { ...complete.seller, alerts: badToken } }))
    expect(refused.ok).toBe(false)
    expect(findClaim(refused, NODE)?.detail).toMatch(/seller\.alerts\.telegram\.botTokenEnv must be/)
    expect(refused.metadata).toBeUndefined()
  })

  it('enforces exact 8,192 / 8,193 bodyInject boundaries (setting bodyInjectOmitted: true above cap while preserving configJson)', async () => {
    const makeInjectOfLength = (totalLength: number): string => {
      const prefix = '{"pad":"'
      const suffix = '"}'
      const out = `${prefix}${'x'.repeat(totalLength - prefix.length - suffix.length)}${suffix}`
      expect(out.length).toBe(totalLength)
      return out
    }

    const atLimit = makeInjectOfLength(MAX_ATTESTED_BODY_INJECT_LENGTH)
    const atLimitRes = await runDstackWith(sampleConfig, atLimit)
    expect(atLimitRes.ok).toBe(true)
    expect(atLimitRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'dstack',
        configJson: returnedConfig(),
        bodyInject: atLimit,
      },
      teeFacts,
    })
    expect(parseAttestedSellerConfig(atLimitRes.metadata?.['sellerConfig'])).toStrictEqual(atLimitRes.metadata?.['sellerConfig'])

    const overLimit = makeInjectOfLength(MAX_ATTESTED_BODY_INJECT_LENGTH + 1)
    const overLimitRes = await runDstackWith(sampleConfig, overLimit)
    expect(overLimitRes.ok).toBe(true)
    expect(overLimitRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'dstack',
        configJson: returnedConfig(),
        bodyInjectOmitted: true,
      },
      teeFacts,
    })
    expect(parseAttestedSellerConfig(overLimitRes.metadata?.['sellerConfig'])).toStrictEqual(overLimitRes.metadata?.['sellerConfig'])
  })

  it('enforces exact 262,144 / 262,145 configJson boundaries (omitting metadata above cap while keeping attestation passing)', async () => {
    const makeConfigOfLength = (totalLength: number): string => {
      const padded = sampleConfig.replace('vendor/model-a', `vendor/model-a${'x'.repeat(totalLength - sampleConfig.length)}`)
      expect(padded.length).toBe(totalLength)
      return padded
    }

    const atLimit = makeConfigOfLength(MAX_ATTESTED_CONFIG_JSON_LENGTH)
    const atLimitRes = await runDstackWith(atLimit)
    expect(atLimitRes.ok).toBe(true)
    expect(atLimitRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'dstack',
        configJson: returnedConfig(JSON.parse(atLimit).seller.providers.primary.services['model-a'].upstreamModel),
      },
      teeFacts,
    })
    expect(parseAttestedSellerConfig(atLimitRes.metadata?.['sellerConfig'])).toStrictEqual(atLimitRes.metadata?.['sellerConfig'])

    const overLimit = makeConfigOfLength(MAX_ATTESTED_CONFIG_JSON_LENGTH + 1)
    const overLimitRes = await runDstackWith(overLimit)
    expect(overLimitRes.ok).toBe(true)
    expect(findClaim(overLimitRes, NODE)?.ok).toBe(true)
    expect(findClaim(overLimitRes, claimId('seller-node-upstreams'))?.ok).toBe(true)
    expect(overLimitRes.metadata).toStrictEqual({ teeFacts })
  })

  it('returns the same for a gzipped Confidential Space config as for the plain one', async () => {
    const inject = '{"custom_flag":true}'
    const plain = await runConfidentialSpaceWith(sampleConfig, inject)
    const gzipped = await runConfidentialSpaceWith(sampleConfig, inject, true)
    expect(gzipped.ok).toBe(true)
    expect(gzipped.metadata).toStrictEqual({ sellerConfig: { platform: 'confidential-space', configJson: returnedConfig(), bodyInject: inject }, teeFacts })
    expect(gzipped.metadata).toStrictEqual(plain.metadata)
  })

  it('passes a gzipped config over the returned size, up to the largest allowed, without sellerConfig', async () => {
    for (const [length, returned] of [
      [MAX_ATTESTED_CONFIG_JSON_LENGTH, true],
      [MAX_ATTESTED_CONFIG_JSON_LENGTH + 1, false],
      [MAX_SELLER_CONFIG_BYTES, false],
    ] as const) {
      const res = await runConfidentialSpaceWith(sampleConfig.padEnd(length), '{"custom_flag":true}', true)
      expect(res.ok).toBe(true)
      expect(findClaim(res, NODE)?.ok).toBe(true)
      expect(findClaim(res, claimId('seller-node-upstreams'))?.ok).toBe(true)
      expect(res.metadata?.['sellerConfig'] !== undefined).toBe(returned)
    }
  })

  it('passes the seller whatever happens to the returned copy', async () => {
    // An address with an international name gets longer as an origin: here the copy grows over the cap.
    const { seller } = JSON.parse(sampleConfig)
    const fallbackUpstreams = Array(9_000).fill({ baseUrl: 'https://\u00fc.io' })
    const config = JSON.stringify({ seller: { providers: { primary: { ...seller.providers.primary, fallbackUpstreams } } } })
    expect(config.length).toBeLessThan(MAX_ATTESTED_CONFIG_JSON_LENGTH)
    const grown = await runConfidentialSpaceWith(config)
    expect(findClaim(grown, claimId('seller-node-upstreams'))).toMatchObject({ ok: true, detail: 'https://api.example.com, https://xn--tda.io' })
    expect(grown.ok).toBe(true)
    expect(grown.metadata).toStrictEqual({ teeFacts })
  })

  it('omits metadata on Confidential Space token failure and unapproved dstack app compose', async () => {
    // Confidential Space token verification failure
    const failingToken: VerifyConfidentialSpaceTokenFn = async () => { throw new Error('invalid signature') }
    const { ctx: csFailCtx } = makeCtx(async (nonce) => {
      const bundle = { 'seller-node-tee-genuine': encodeConfidentialSpaceEvidence('bad-token') }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    const csFailRes = await runVerify(csFailCtx, okVerify, failingToken)
    expect(csFailRes.ok).toBe(false)
    expect(findClaim(csFailRes, NODE)?.ok).toBe(false)
    expect(csFailRes.metadata).toBeUndefined()

    // Unapproved dstack app compose
    const badApp = appCompose(referenceCompose(), { pre_launch_script: 'echo bad' })
    const badBoot = bootEvents(badApp)
    const badAppVerify: VerifyQuoteFn = async (quote) => ({
      status: 'UpToDate',
      td: td({ rtMr3: badBoot.rtmr3, reportData: quote.length === 64 ? new Uint8Array(quote) : new Uint8Array(64) }),
    })
    const { ctx: badAppCtx } = makeCtx(async (nonce) => {
      const bundle = {
        'seller-node-tee-genuine': encodeTeeTdxEvidence(boundNodeQuote(nonce), undefined, undefined, {
          eventLog: badBoot.eventLog,
          appCompose: badApp,
        }),
      }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    const badAppRes = await runVerify(badAppCtx, badAppVerify)
    expect(badAppRes.ok).toBe(false)
    expect(findClaim(badAppRes, NODE)?.ok).toBe(false)
    expect(badAppRes.metadata).toBeUndefined()
  })

  it('keeps exported attested config cap constants identical to packages/node/src/verification/tee-status.ts', () => {
    expect(MAX_ATTESTED_CONFIG_JSON_LENGTH).toBe(NODE_MAX_ATTESTED_CONFIG_JSON_LENGTH)
    expect(MAX_ATTESTED_BODY_INJECT_LENGTH).toBe(NODE_MAX_ATTESTED_BODY_INJECT_LENGTH)
  })
})
