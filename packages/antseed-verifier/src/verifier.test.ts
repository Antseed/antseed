import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import type { SellerRequest, SellerResponse, VerifyContext } from './antseed-node-types.js'
import { runVerify } from './verifier.js'
import {
  ATTEST_PATH,
  VERIFIER_ID,
  bundleDigest,
  claimId,
  computeReportData,
  decodeAttestRequest,
  encodeAttestRequest,
  encodeAttestResponse,
  sellerBoundPreimage,
} from './shared.js'
import { encodeTeeTdxEvidence, type TdMeasurements, type VerifyQuoteFn } from './caps/tee-tdx.js'
import { evmAddressFromPrivateKey, signerFromPrivateKey } from './caps/seller-bound.js'
import { PROVIDER_CLAIMS_CAP_ID, claimsReportData } from './caps/provider-claims.js'
import { appCompose, bootEvents, referenceCompose, testBuilds } from './dstack-build.fixture.js'
import { UPSTREAM_POLICY_MAX_DETAIL, upstreamPolicyCapability } from './caps/upstream-policy.js'

/** Counts route derivations, to show that a round without an upstream policy never derives routes. */
const derived = vi.hoisted(() => ({ calls: 0 }))
vi.mock('./seller-routes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./seller-routes.js')>()
  return {
    ...actual,
    deriveSellerRoutes: (...args: Parameters<typeof actual.deriveSellerRoutes>) => {
      derived.calls++
      return actual.deriveSellerRoutes(...args)
    },
  }
})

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
  })
})

describe('runVerify — upstream policy from the verify context', () => {
  const POLICY = claimId('seller-node-upstream-policy')
  const POLICY_ID = 'ab'.repeat(32)
  const UPSTREAMS = claimId('seller-node-upstreams')
  /** The reference compose's seller config text, whose digest the summary reports. */
  const configText = (Object.values(referenceCompose()['configs']) as { content: string }[])[0]!.content
  const configDigest = createHash('sha256').update(configText, 'utf8').digest('hex')
  const upstreamPolicy = {
    version: 1 as const,
    id: POLICY_ID,
    services: {
      '<service-id>': [{ baseUrl: 'https://upstream.example', upstreamModel: '<upstream-model-id>' }],
      'glm-5.3': [{ baseUrl: 'https://upstream.example', upstreamModel: 'z-ai/glm-5.3' }],
    },
  }

  it('adds the summary claim and one sub-claim per service, and leaves ok unchanged', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
    const without = await runVerify(ctx, okVerify)
    derived.calls = 0
    const r = await runVerify({ ...ctx, upstreamPolicy }, okVerify)
    // The routes are derived once, for the policy.
    expect(derived.calls).toBe(1)
    expect(r.ok).toBe(true)
    expect(r.ok).toBe(without.ok)
    expect(r.claims.slice(0, without.claims.length)).toEqual(without.claims)
    // The registered capability counts no seller image yet, so each requested service fails on the image.
    expect(r.claims.slice(without.claims.length)).toEqual([
      { claim: POLICY, ok: false, detail: `v1 policy=${POLICY_ID} config=${configDigest} inject=none pass=0 fail=2` },
      { claim: `${POLICY}/<service-id>`, ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) },
      { claim: `${POLICY}/glm-5.3`, ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) },
    ])
  })

  it('a failing service never fails the overall verdict', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
    for (const policy of [upstreamPolicy, { ...upstreamPolicy, version: 2 }, null, 'not a policy']) {
      const r = await runVerify({ ...ctx, upstreamPolicy: policy as VerifyContext['upstreamPolicy'] }, okVerify)
      expect(r.ok).toBe(true)
      expect(findClaim(r, POLICY)?.ok).toBe(false)
    }
    // A malformed policy is reported, not thrown.
    const bad = await runVerify({ ...ctx, upstreamPolicy: null as unknown as VerifyContext['upstreamPolicy'] }, okVerify)
    expect(findClaim(bad, POLICY)?.detail).toMatch(/^v1 policy=invalid error=invalid-policy: /)
    // Without a verified seller node, the policy is not evaluated and ok fails on the node as before.
    const noNode = makeCtx(async () => ok200(encodeAttestResponse({})))
    const failed = await runVerify({ ...noNode.ctx, upstreamPolicy }, okVerify)
    expect(failed.ok).toBe(false)
    expect(findClaim(failed, POLICY)?.detail).toBe(`v1 policy=${POLICY_ID} error=node-not-verified: the seller node claim did not pass in this round`)
  })

  it('without ctx.upstreamPolicy the claim list is exactly today\'s', async () => {
    // A seller naming the capability in its answer changes nothing: the capability is not even called.
    const { ctx } = makeCtx(async (nonce) => {
      const bundle = { 'seller-node-tee-genuine': nodeQuoteEvidence(nonce), 'seller-node-upstream-policy': new TextEncoder().encode('{"ok":true}') }
      return ok200(encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }))
    })
    const spy = vi.spyOn(upstreamPolicyCapability, 'verify')
    derived.calls = 0
    try {
      const r = await runVerify(ctx, okVerify)
      expect(r.ok).toBe(true)
      expect(r.claims.map((c) => c.claim)).toEqual([NODE, UPSTREAMS, BOUND, MEASURED])
      const plain = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
      expect((await runVerify(plain.ctx, okVerify)).claims.map((c) => c.claim)).toEqual([NODE, UPSTREAMS, BOUND, MEASURED])
      expect(spy).not.toHaveBeenCalled()
      // Nor are the seller's routes derived.
      expect(derived.calls).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('says why a required upstream policy capability fails when no policy is passed', async () => {
    const noPolicy = { claim: POLICY, ok: false, detail: 'v1 policy=none error=no-policy: the upstream policy capability is required but no policy was passed' }
    const menu = [
      'seller-node-tee-genuine',
      'seller-provider-tee-genuine',
      'seller-provider-gpu-cc',
      'seller-provider-claims',
      'seller-bound',
      'seller-provider-measured-image',
    ]
    process.env['ANTSEED_VERIFIER_REQUIRED_CAPS'] = 'seller-node-tee-genuine,seller-bound,seller-node-upstream-policy'
    const spy = vi.spyOn(upstreamPolicyCapability, 'verify')
    derived.calls = 0
    try {
      const { ctx, seen } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
      const r = await runVerify(ctx, okVerify)
      expect(r.ok).toBe(false)
      // Every other claim passes: the policy claim alone says why ok is false.
      expect(r.claims.filter((c) => c.claim !== POLICY).every((c) => c.ok || c.claim === MEASURED)).toBe(true)
      expect(r.claims.filter((c) => c.claim.startsWith(POLICY))).toEqual([noPolicy])
      expect(noPolicy.detail.length).toBeLessThanOrEqual(UPSTREAM_POLICY_MAX_DETAIL)
      // The request is today's, byte for byte, and neither the capability nor the route derivation runs.
      expect(seen.req?.body).toEqual(encodeAttestRequest(seen.nonce!, menu, true))
      expect(spy).not.toHaveBeenCalled()
      expect(derived.calls).toBe(0)
      // A round that ends before any evidence is checked says the same.
      const unavailable = makeCtx(() => ({ statusCode: 503, headers: {}, body: new Uint8Array() }))
      const ended = await runVerify(unavailable.ctx, okVerify)
      expect(ended.ok).toBe(false)
      expect(ended.claims.filter((c) => c.claim.startsWith(POLICY))).toEqual([noPolicy])
      expect(ended.claims.filter((c) => c.claim !== POLICY).map((c) => c.detail)).toEqual(['attestation service returned HTTP 503', 'attestation service returned HTTP 503'])
    } finally {
      spy.mockRestore()
      delete process.env['ANTSEED_VERIFIER_REQUIRED_CAPS']
    }
  })

  it('answers the policy with one summary claim when the round ends early, and leaves ok as it was', async () => {
    const notJudged = { claim: POLICY, ok: false, detail: `v1 policy=${POLICY_ID} error=node-not-verified: the seller node claim did not pass in this round` }
    const unavailable = makeCtx(() => ({ statusCode: 503, headers: {}, body: new Uint8Array() }))
    const plain = await runVerify(unavailable.ctx, okVerify)
    const valid = await runVerify({ ...unavailable.ctx, upstreamPolicy }, okVerify)
    expect(valid).toEqual({ ok: false, claims: [...plain.claims, notJudged] })
    const malformed = await runVerify({ ...unavailable.ctx, upstreamPolicy: { ...upstreamPolicy, version: 2 } as unknown as VerifyContext['upstreamPolicy'] }, okVerify)
    expect(malformed).toEqual({ ok: false, claims: [...plain.claims, { claim: POLICY, ok: false, detail: `v1 policy=${POLICY_ID} error=invalid-policy: the policy version is not 1` }] })
    // A failed request, an answer that does not decode and a malformed peer id end the round early too.
    const ended = [
      makeCtx(() => { throw new Error('connection reset') }),
      makeCtx(() => ok200(new TextEncoder().encode('not an attestation answer'))),
      makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)), 'not-a-peer-id'),
    ]
    for (const [i, { ctx }] of ended.entries()) {
      const r = await runVerify({ ...ctx, upstreamPolicy }, okVerify)
      expect(r.ok, `case ${i}`).toBe(false)
      expect(r.claims.filter((c) => c.claim.startsWith(POLICY)), `case ${i}`).toEqual([notJudged])
    }
    // A buyer that requires the capability still gets one summary claim.
    process.env['ANTSEED_VERIFIER_REQUIRED_CAPS'] = 'seller-node-tee-genuine,seller-node-upstream-policy'
    try {
      const required = await runVerify({ ...unavailable.ctx, upstreamPolicy }, okVerify)
      expect(required.claims.filter((c) => c.claim.startsWith(POLICY))).toEqual([notJudged])
    } finally {
      delete process.env['ANTSEED_VERIFIER_REQUIRED_CAPS']
    }
  })

  it('counts a policy getter that throws as an invalid policy', async () => {
    const { ctx } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
    const throwing = Object.defineProperty({ ...ctx }, 'upstreamPolicy', { enumerable: true, get() { throw new Error('boom') } }) as VerifyContext
    const r = await runVerify(throwing, okVerify)
    expect(r.ok).toBe(true)
    expect(r.claims.filter((c) => c.claim.startsWith(POLICY))).toEqual([{ claim: POLICY, ok: false, detail: 'v1 policy=invalid error=invalid-policy: the policy could not be read' }])
  })

  it('judges the policy as the caller passed it, whatever the caller changes while the seller answers', async () => {
    const run = async (passed: Record<string, unknown>, change: (p: Record<string, unknown>) => void) => {
      let answer!: () => void
      const answered = new Promise<void>((resolve) => { answer = resolve })
      const { ctx } = makeCtx(async (nonce) => {
        await answered
        return ok200(await nodeEvidence(nonce))
      })
      const pending = runVerify({ ...ctx, upstreamPolicy: passed as unknown as VerifyContext['upstreamPolicy'] }, okVerify)
      change(passed)
      answer()
      const r = await pending
      return r.claims.filter((c) => c.claim.startsWith(POLICY))
    }
    const valid = await run(structuredClone(upstreamPolicy), (p) => {
      p['id'] = 'cd'.repeat(32)
      const services = p['services'] as Record<string, unknown>
      delete services['glm-5.3']
      services['qwen-4'] = [{ baseUrl: 'https://upstream.example', upstreamModel: 'qwen/qwen-4' }]
      p['version'] = 2
    })
    expect(valid).toEqual([
      { claim: POLICY, ok: false, detail: `v1 policy=${POLICY_ID} config=${configDigest} inject=none pass=0 fail=2` },
      { claim: `${POLICY}/<service-id>`, ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) },
      { claim: `${POLICY}/glm-5.3`, ok: false, detail: expect.stringMatching(/^fail unsupported-image: /) },
    ])
    // A policy refused at entry stays refused when the caller repairs it.
    const refused = await run({ ...structuredClone(upstreamPolicy), version: 2 }, (p) => { p['version'] = 1 })
    expect(refused).toEqual([{ claim: POLICY, ok: false, detail: `v1 policy=${POLICY_ID} error=invalid-policy: the policy version is not 1` }])
  })

  it('sends the same attestation request with and without a policy', async () => {
    const menu = [
      'seller-node-tee-genuine',
      'seller-provider-tee-genuine',
      'seller-provider-gpu-cc',
      'seller-provider-claims',
      'seller-bound',
      'seller-provider-measured-image',
    ]
    const bodies: Uint8Array[] = []
    for (const policy of [undefined, upstreamPolicy, null]) {
      const { ctx, seen } = makeCtx(async (nonce) => ok200(await nodeEvidence(nonce)))
      await runVerify(policy === undefined ? ctx : { ...ctx, upstreamPolicy: policy as VerifyContext['upstreamPolicy'] }, okVerify)
      expect(seen.caps).toEqual(menu)
      // The body is today's encoding of the round's nonce and the menu, byte for byte.
      expect(seen.req?.body).toEqual(encodeAttestRequest(seen.nonce!, menu, true))
      bodies.push(encodeAttestRequest(new Uint8Array(32), seen.caps!, seen.bindChannel))
    }
    expect(bodies[1]).toEqual(bodies[0])
    expect(bodies[2]).toEqual(bodies[0])
  })
})
