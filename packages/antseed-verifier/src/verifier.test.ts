import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import type { SellerRequest, SellerResponse, VerifyContext } from './antseed-node-types.js'
import { runVerify } from './verifier.js'
import teeProviderPlugins from './tee-provider-plugins.json' with { type: 'json' }
import {
  ATTEST_PATH,
  VERIFIER_ID,
  bundleDigest,
  claimId,
  computeReportData,
  decodeAttestRequest,
  encodeAttestResponse,
  sellerBoundPreimage,
} from './shared.js'
import { encodeConfidentialSpaceEvidence, encodeTeeTdxEvidence, type TdMeasurements, type VerifyQuoteFn } from './caps/tee-tdx.js'
import { CS_AUDIENCE, CS_ISSUER, CS_SECRETS_ENV, CS_SELLER_CONFIG_ENV, CS_SELLER_CONFIG_GZ_ENV, MAX_SELLER_CONFIG_BYTES, confidentialSpaceNonce, type VerifyConfidentialSpaceTokenFn } from './confidential-space.js'
import { evmAddressFromPrivateKey, signerFromPrivateKey } from './caps/seller-bound.js'
import { PROVIDER_CLAIMS_CAP_ID, claimsReportData } from './caps/provider-claims.js'
import { MAX_ATTESTED_BODY_INJECT_LENGTH, MAX_ATTESTED_CONFIG_JSON_LENGTH } from './index.js'
import { ALLOWED_BODY_INJECT, REFUSED_BODY_INJECTS, TEST_IMAGE, appCompose, bootEvents, referenceCompose, testBuilds, withSellerConfigContent } from './dstack-build.fixture.js'
import {
  MAX_ATTESTED_BODY_INJECT_LENGTH as NODE_MAX_ATTESTED_BODY_INJECT_LENGTH,
  MAX_ATTESTED_CONFIG_JSON_LENGTH as NODE_MAX_ATTESTED_CONFIG_JSON_LENGTH,
  parseAttestedSellerConfig,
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
    // measured-image derives from the provider quote but never passes without a policy.
    expect(findClaim(r, MEASURED)?.ok).toBe(false)
    expect(findClaim(r, MEASURED)?.detail).toMatch(/no approved measurement set configured/)
  })

  it('fails the provider tee when the attested provider is not where the seller sends prompts', async () => {
    // Fetched from another host, or by an older prover that doesn't report where.
    for (const origin of ['https://other.example', null]) {
      const { ctx } = makeCtx(async (nonce) => ok200(await fullBundleEvidence(nonce, sign, origin)))
      const r = await runVerify(ctx, okVerify)
      // The node still passes: what the seller can see is unchanged. Only the provider claim fails.
      expect(r.ok).toBe(true)
      expect(findClaim(r, NODE)?.ok).toBe(true)
      expect(findClaim(r, PROVIDER)).toMatchObject({ ok: false, detail: expect.stringMatching(/sends prompts to https:\/\/upstream\.example, not only to the attested provider/) })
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

  it('still reports measured-image ok:false with no policy configured', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await fullBundleEvidence(nonce)))
    const r = await runVerify(ctx, okVerify)
    expect(findClaim(r, MEASURED)?.ok).toBe(false)
    expect(findClaim(r, MEASURED)?.detail).toMatch(/no approved measurement set configured/)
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
    expect(r.metadata).toBeUndefined()
  })
})

describe('runVerify — attested sellerConfig metadata', () => {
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

  /** What is returned for sampleConfig: the fixed list of fields. */
  const returnedConfig = (upstreamModel = 'vendor/model-a') => JSON.stringify({
    seller: { providers: { primary: { plugin: 'openai', baseUrl: 'https://api.example.com/v1', services: { 'model-a': { upstreamModel } } } } },
  })

  /** Every copy handed out must be one the buyer's parser accepts unchanged. */
  function acceptedByParser(res: Awaited<ReturnType<typeof runVerify>>) {
    const copy = res.metadata?.['sellerConfig']
    if (copy !== undefined) expect(parseAttestedSellerConfig(copy)).toStrictEqual(copy)
    return res
  }

  async function runDstackWith(configJson: string, { bodyInject, providerEvidence }: { bodyInject?: string; providerEvidence?: Uint8Array } = {}) {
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
        ...(providerEvidence ? { 'seller-provider-tee-genuine': providerEvidence } : {}),
      }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    return acceptedByParser(await runVerify(ctx, verify))
  }

  async function runConfidentialSpaceWith(configJson: string, { bodyInject, providerEvidence, gzipped = false }: { bodyInject?: string; providerEvidence?: Uint8Array; gzipped?: boolean } = {}) {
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
        ...(providerEvidence ? { 'seller-provider-tee-genuine': providerEvidence } : {}),
      }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    return acceptedByParser(await runVerify(ctx, okVerify, verifyToken))
  }

  it.each([
    { label: 'unset', bodyInject: undefined },
    { label: 'set', bodyInject: ALLOWED_BODY_INJECT },
  ])('emits metadata.sellerConfig for passing dstack and Confidential Space nodes (bodyInject $label) and round-trips through parseAttestedSellerConfig', async ({ bodyInject }) => {
    const dstackRes = await runDstackWith(sampleConfig, { bodyInject })
    expect(dstackRes.ok).toBe(true)
    expect(dstackRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'dstack',
        configJson: returnedConfig(),
        ...(bodyInject !== undefined ? { bodyInject } : {}),
      },
    })
    expect(parseAttestedSellerConfig(dstackRes.metadata?.['sellerConfig'])).toStrictEqual(dstackRes.metadata?.['sellerConfig'])

    const csRes = await runConfidentialSpaceWith(sampleConfig, { bodyInject })
    expect(csRes.ok).toBe(true)
    expect(csRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'confidential-space',
        configJson: returnedConfig(),
        ...(bodyInject !== undefined ? { bodyInject } : {}),
      },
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
            pathRewrite: {
              '/v1/chat/completions': '/example-secret/chat/completions',
              '/v1/responses': '/v2/responses?key=example-secret',
              '/v1/models': '/api/models#example-secret',
              '/v1/messages?key=example-secret-1': '/v1/messages',
              '/v1/messages?key=example-secret-2': '/v2/messages',
              '/example-secret/v1/messages': '/v3/messages',
            },
            defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, ...hidden },
            fallbackUpstreams: [
              {
                baseUrl: 'https://fallback.example.com:8443/example-secret/',
                apiKeyEnv: 'OPENAI_API_KEY',
                pathRewrite: { '/v1/chat/completions?key=example-secret': '/example-secret' },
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
          claude: { plugin: 'anthropic', pathRewrite: { '/v1/messages': '/v2/messages' } },
        },
      },
    }
    const returned = { seller: { providers: {
      primary: {
        plugin: '@antseed/provider-openai',
        baseUrl: 'https://api.example.com/…/v1?…',
        // Every rule is listed, also those that look alike once a query is cut.
        pathRewrite: [
          { from: '/v1/chat/completions', to: '/…/chat/completions' },
          { from: '/v1/responses', to: '/v2/responses?…' },
          { from: '/v1/models', to: '/api/models#…' },
          { from: '/v1/messages?…', to: '/v1/messages' },
          { from: '/v1/messages?…', to: '/v2/messages' },
          { from: '/…/v1/messages', to: '/v3/messages' },
        ],
        fallbackUpstreams: [
          { baseUrl: 'https://fallback.example.com:8443/…', pathRewrite: [{ from: '/v1/chat/completions?…', to: '/…' }], services: { 'model-a': { upstreamModel: 'fallback/model-a' }, 'model-b': {}, 'model-d': {}, 'model-e': {} } },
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

    // Also with repeated keys: the last one counts, and the earlier one is not returned either.
    const repeated = `{"seller":${JSON.stringify({ alerts, providers: hidden })},${JSON.stringify(complete).slice(1)}`
    for (const config of [JSON.stringify(complete, null, 2), repeated]) {
      const res = await run(config, { bodyInject: ALLOWED_BODY_INJECT })
      expect(findClaim(res, NODE)).toMatchObject({ ok: true })
      expect(res.ok).toBe(true)
      const { configJson, ...others } = res.metadata?.['sellerConfig'] as { configJson: string }
      expect(JSON.parse(configJson)).toStrictEqual(returned)
      expect(others).toStrictEqual({ platform, bodyInject: ALLOWED_BODY_INJECT })
      expect(JSON.stringify(res)).not.toMatch(/example-secret|OPENAI_API_KEY|ALERTS_TELEGRAM/)
    }

    // The settings that are not returned are still checked: a config that breaks a rule there is refused.
    const badToken = { ...alerts, telegram: { ...alerts.telegram, botTokenEnv: 'OPENAI_API_KEY' } }
    const refused = await run(JSON.stringify({ ...complete, seller: { ...complete.seller, alerts: badToken } }))
    expect(refused.ok).toBe(false)
    expect(findClaim(refused, NODE)?.detail).toMatch(/seller\.alerts\.telegram\.botTokenEnv must be/)
    expect(refused.metadata).toBeUndefined()
  })

  it.each([
    { platform: 'dstack', run: runDstackWith },
    { platform: 'confidential-space', run: runConfidentialSpaceWith },
  ])('fails a $platform seller node that sets OPENAI_BODY_INJECT_JSON to anything but the allowed setting', async ({ run }) => {
    for (const inject of REFUSED_BODY_INJECTS) {
      const res = await run(sampleConfig, { bodyInject: inject })
      expect(res.ok, inject).toBe(false)
      expect(findClaim(res, NODE), inject).toMatchObject({ ok: false, detail: expect.stringMatching(/environment OPENAI_BODY_INJECT_JSON /) })
      expect(res.metadata, inject).toBeUndefined()
    }
  })

  it.each([
    { platform: 'dstack', run: runDstackWith },
    { platform: 'confidential-space', run: runConfidentialSpaceWith },
  ])('returns the paths and path rewrites of the $platform config beside its model names', async ({ run }) => {
    const services = { 'model-a': { upstreamModel: 'vendor/model-b' } }
    const primary = {
      plugin: 'openai',
      baseUrl: 'https://api.example.com/api/v1',
      fallbackUpstreams: [{ baseUrl: 'https://backup.example.com/openai/v1beta', services }],
      services,
    }
    const rewritten = (pathRewrite: unknown, fallbackRewrite: unknown) => ({
      ...primary, pathRewrite, fallbackUpstreams: [{ ...primary.fallbackUpstreams[0], pathRewrite: fallbackRewrite }],
    })
    const configured = rewritten({ '/v1/chat/completions': '/chat/completions' }, { '/v1/chat/completions': '/v4/chat/completions' })
    const res = await run(JSON.stringify({ seller: { providers: { primary: { ...configured, apiKeyEnv: 'OPENAI_API_KEY' } } } }))
    // A model served under another name is shown, not refused.
    expect(res.ok).toBe(true)
    const { configJson } = res.metadata?.['sellerConfig'] as { configJson: string }
    expect(JSON.parse(configJson)).toStrictEqual({ seller: { providers: { primary: rewritten(
      [{ from: '/v1/chat/completions', to: '/chat/completions' }],
      [{ from: '/v1/chat/completions', to: '/v4/chat/completions' }],
    ) } } })
    // The upstream hosts are still reported as origins.
    expect(findClaim(res, claimId('seller-node-upstreams'))?.detail).toBe('https://api.example.com, https://backup.example.com')
  })

  it('enforces exact 8,192 / 8,193 bodyInject boundaries (setting bodyInjectOmitted: true above cap while preserving configJson)', async () => {
    const makeInjectOfLength = (totalLength: number): string => {
      // Only the allowed setting passes; spaces around it don't change it.
      const out = ALLOWED_BODY_INJECT.padEnd(totalLength)
      expect(out.length).toBe(totalLength)
      return out
    }

    const atLimit = makeInjectOfLength(MAX_ATTESTED_BODY_INJECT_LENGTH)
    const atLimitRes = await runDstackWith(sampleConfig, { bodyInject: atLimit })
    expect(atLimitRes.ok).toBe(true)
    expect(atLimitRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'dstack',
        configJson: returnedConfig(),
        bodyInject: atLimit,
      },
    })
    expect(parseAttestedSellerConfig(atLimitRes.metadata?.['sellerConfig'])).toStrictEqual(atLimitRes.metadata?.['sellerConfig'])

    const overLimit = makeInjectOfLength(MAX_ATTESTED_BODY_INJECT_LENGTH + 1)
    const overLimitRes = await runDstackWith(sampleConfig, { bodyInject: overLimit })
    expect(overLimitRes.ok).toBe(true)
    expect(overLimitRes.metadata).toStrictEqual({
      sellerConfig: {
        platform: 'dstack',
        configJson: returnedConfig(),
        bodyInjectOmitted: true,
      },
    })
    expect(parseAttestedSellerConfig(overLimitRes.metadata?.['sellerConfig'])).toStrictEqual(overLimitRes.metadata?.['sellerConfig'])
  })

  const platforms = [
    { platform: 'dstack', run: runDstackWith },
    { platform: 'confidential-space', run: runConfidentialSpaceWith },
  ]
  const primary = JSON.parse(sampleConfig).seller.providers.primary
  const configWith = (fields: object) => JSON.stringify({ seller: { providers: { primary: { ...primary, ...fields } } } })

  it.each(platforms)('returns the $platform config summary however long the config itself is', async ({ platform, run }) => {
    const res = await run(sampleConfig.padEnd(MAX_ATTESTED_CONFIG_JSON_LENGTH + 1))
    expect(res.ok).toBe(true)
    expect(res.metadata).toStrictEqual({ sellerConfig: { platform, configJson: returnedConfig() } })
  })

  const summaryRoom = MAX_ATTESTED_CONFIG_JSON_LENGTH - returnedConfig('').length
  const withModelName = (upstreamModel: string) => configWith({ services: { 'model-a': { upstreamModel } } })

  it.each(platforms)('returns a $platform config summary of exactly 262,144 bytes', async ({ platform, run }) => {
    const upstreamModel = 'x'.repeat(summaryRoom)
    const res = await run(withModelName(upstreamModel))
    expect(res.ok).toBe(true)
    expect(res.metadata).toStrictEqual({ sellerConfig: { platform, configJson: returnedConfig(upstreamModel) } })
  })

  // A one-letter path segment is shown as `…`, three bytes, so the summary is longer than the config.
  const longAddress = `https://api.example.com${'/x'.repeat(70_000)}`
  it.each(platforms.flatMap((p) => [
    { ...p, label: 'one byte over', config: withModelName('x'.repeat(summaryRoom + 1)) },
    { ...p, label: 'over in bytes, not in characters', config: withModelName('€'.repeat(Math.ceil(summaryRoom / 3) + 1)) },
    { ...p, label: 'long path in a config under the cap', config: configWith({ baseUrl: longAddress }) },
    { ...p, label: 'long fallback path', config: configWith({ fallbackUpstreams: [{ baseUrl: longAddress }] }) },
  ]))('fails a $platform seller node whose config summary is over 262,144 bytes ($label)', async ({ label, config, run }) => {
    if (label.includes('under the cap')) expect(config.length).toBeLessThan(MAX_ATTESTED_CONFIG_JSON_LENGTH)
    const res = await run(config)
    expect(res.ok).toBe(false)
    expect(findClaim(res, NODE)).toMatchObject({ ok: false, detail: expect.stringMatching(/seller config summary is over 262144 bytes/) })
    expect(findClaim(res, claimId('seller-node-upstreams'))).toBeUndefined()
    expect(res.metadata).toBeUndefined()
  })

  describe('a provider quote from another host than the seller node config names', () => {
    const evidence = encodeTeeTdxEvidence(randomBytes(64), undefined, undefined, { origin: 'https://other.example' })
    const refused = { ok: false, detail: expect.stringMatching(/sends prompts to https:\/\/api\.example\.com, not only to the attested provider/) }

    it.each(platforms)('fails when the $platform config summary is too long', async ({ run }) => {
      const res = await run(withModelName('x'.repeat(summaryRoom + 1)), { providerEvidence: evidence })
      expect(findClaim(res, NODE)?.ok).toBe(false)
      expect(findClaim(res, PROVIDER)).toMatchObject(refused)
    })

    it.each(platforms)('fails when building the $platform config summary throws', async ({ run }) => {
      const byteLength = Buffer.byteLength
      const spy = vi.spyOn(Buffer, 'byteLength').mockImplementation((value, encoding) => {
        if (value === returnedConfig()) throw new Error('summary failed')
        return byteLength(value, encoding)
      })
      try {
        const res = await run(sampleConfig, { providerEvidence: evidence })
        expect(res.ok).toBe(false)
        expect(findClaim(res, NODE)).toMatchObject({ ok: false, detail: expect.stringMatching(/summary failed/) })
        expect(findClaim(res, PROVIDER)).toMatchObject(refused)
        expect(res.metadata).toBeUndefined()
      } finally {
        spy.mockRestore()
      }
    })
  })

  /** The passing provider's summary for a config with these fields. */
  const summaryOf = async (run: typeof runDstackWith, fields: object) => {
    const res = await run(configWith(fields))
    expect(res.ok).toBe(true)
    const { configJson } = res.metadata?.['sellerConfig'] as { configJson: string }
    return JSON.parse(configJson).seller.providers.primary
  }

  it.each(platforms)('leaves a path rewrite map the seller node drops out of the $platform config summary', async ({ run }) => {
    const own = { '/v1/chat/completions': '/v2/chat/completions' }
    const shown = [{ from: '/v1/chat/completions', to: '/v2/chat/completions' }]
    for (const dropped of [{}, { ['__proto__']: '/v9' }]) {
      const summary = await summaryOf(run, {
        pathRewrite: { ...own, ...dropped },
        fallbackUpstreams: [{ baseUrl: 'https://a.example.com', pathRewrite: dropped }, { baseUrl: 'https://b.example.com', pathRewrite: { ...dropped, ...own } }],
      })
      expect(summary.pathRewrite).toStrictEqual(shown)
      // With no rule left, the seller node uses the provider's rewrites for the fallback.
      expect(summary.fallbackUpstreams).toStrictEqual([{ baseUrl: 'https://a.example.com' }, { baseUrl: 'https://b.example.com', pathRewrite: shown }])
      expect(await summaryOf(run, { pathRewrite: dropped })).not.toHaveProperty('pathRewrite')
    }
  })

  it.each(platforms)('shows the path rewrites of a $platform config only for a plugin that applies them', async ({ run }) => {
    const pathRewrite = { '/v1/messages': '/v2/messages' }
    expect(await summaryOf(run, { plugin: 'anthropic', baseUrl: undefined, pathRewrite })).not.toHaveProperty('pathRewrite')
    expect(await summaryOf(run, { plugin: '@antseed/provider-typesafe', pathRewrite })).not.toHaveProperty('pathRewrite')
    const shown = [{ from: '/v1/messages', to: '/v2/messages' }]
    expect(await summaryOf(run, { plugin: 'openai', pathRewrite })).toHaveProperty('pathRewrite', shown)
    expect(await summaryOf(run, { plugin: '@antseed/provider-openai', pathRewrite })).toHaveProperty('pathRewrite', shown)
  })

  it('marks exactly the plugins that read OPENAI_PATH_REWRITE_JSON as applying path rewrites', () => {
    for (const [plugin, { pathRewrite = false }] of Object.entries<{ pathRewrite?: boolean }>(teeProviderPlugins)) {
      const source = readFileSync(new URL(`../../../plugins/provider-${plugin}/src/index.ts`, import.meta.url), 'utf8')
      expect(source.includes("config['OPENAI_PATH_REWRITE_JSON']"), plugin).toBe(pathRewrite)
    }
  })

  it.each(platforms)('shows the path a $platform seller node puts before each request path', async ({ run }) => {
    for (const [baseUrl, shown] of [
      ['https://api.example.com/api//.', 'https://api.example.com/api/'],
      ['https://api.example.com/api//', 'https://api.example.com/api'],
      ['https://api.example.com/api//v1', 'https://api.example.com/api//v1'],
      ['https://api.example.com/key/../api/%2e/v1/', 'https://api.example.com/api/v1'],
      ['https://api.example.com/api?', 'https://api.example.com/api?…'],
      ['https://api.example.com/#key', 'https://api.example.com/#…'],
      [' https://api.example.com/ ', 'https://api.example.com'],
    ]) {
      expect(await summaryOf(run, { baseUrl }), baseUrl).toHaveProperty('baseUrl', shown)
      // What fetch sends for a request, when the address has no query or fragment.
      const sent = new URL(`${baseUrl!.trim().replace(/\/+$/, '')}/v1/models`).href
      if (!shown!.includes('…')) expect(sent, baseUrl).toBe(`${shown}/v1/models`)
    }
  })

  it('returns the same for a gzipped Confidential Space config as for the plain one', async () => {
    const bodyInject = ALLOWED_BODY_INJECT
    const plain = await runConfidentialSpaceWith(sampleConfig, { bodyInject })
    const gzipped = await runConfidentialSpaceWith(sampleConfig, { bodyInject, gzipped: true })
    expect(gzipped.ok).toBe(true)
    expect(gzipped.metadata).toStrictEqual({ sellerConfig: { platform: 'confidential-space', configJson: returnedConfig(), bodyInject } })
    expect(gzipped.metadata).toStrictEqual(plain.metadata)
  })

  it('returns the summary of a gzipped config up to the largest allowed', async () => {
    const res = await runConfidentialSpaceWith(sampleConfig.padEnd(MAX_SELLER_CONFIG_BYTES), { bodyInject: ALLOWED_BODY_INJECT, gzipped: true })
    expect(res.ok).toBe(true)
    expect(res.metadata).toStrictEqual({ sellerConfig: { platform: 'confidential-space', configJson: returnedConfig(), bodyInject: ALLOWED_BODY_INJECT } })
  })

  it('returns the summary of a config with deeply nested settings outside it', async () => {
    const nested = await runConfidentialSpaceWith(`${sampleConfig.slice(0, -1)},"telemetry":{"extra":${'['.repeat(100_000)}${']'.repeat(100_000)}}}`)
    expect(nested.ok).toBe(true)
    expect(nested.metadata).toStrictEqual({ sellerConfig: { platform: 'confidential-space', configJson: returnedConfig() } })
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
