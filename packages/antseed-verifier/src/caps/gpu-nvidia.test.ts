import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest'
import { randomBytes } from 'node:crypto'
import { SignJWT, generateKeyPair, type JWTVerifyGetKey } from 'jose'
import {
  makeGpuNvidiaCap,
  makeNrasGpuVerify,
  gpuConfigKey,
  localGpuVerify,
  defaultGpuVerify,
  type GpuVerifyFn,
} from './gpu-nvidia.js'
import type { ClaimResult } from '../antseed-node-types.js'
import { NODE_TEE_CAP_ID, SELLER_BOUND_CAP_ID } from '../claim-ids.js'
import { TEE_LEVEL, teeLevelFromVerify } from '../tee-level.js'
import type { NrasRequest, NvidiaGpuEvidence } from '../nras.js'
import { claimId } from '../shared.js'
import { encodeTeeTdxEvidence, PROVIDER_TEE_CAP_ID } from './tee-tdx.js'
import { noncePubkeySha256V1 } from '../report-data.js'

const CLAIM = claimId('seller-provider-gpu-cc')
const NONCE = randomBytes(32)
const HEX = Buffer.from(NONCE).toString('hex')
const EVIDENCE = new Uint8Array([1, 2, 3])

/** Build a cap with a stub GpuVerifyFn and run one verify round. Evidence is present. */
function verifyWith(stub: GpuVerifyFn, evidence: Uint8Array = EVIDENCE) {
  return makeGpuNvidiaCap(stub).verify({ nonce: NONCE, peerId: 'a'.repeat(40), evidence })
}

describe('seller-provider-gpu-cc cap (injected GpuVerifyFn)', () => {
  it('happy path: claim ok, detail forwarded from the verifier', async () => {
    const stub: GpuVerifyFn = async () => ({ ok: true, detail: '2 NVIDIA GPUs, CC mode enabled, NRAS-verified' })
    const r = await verifyWith(stub)
    expect(r).toMatchObject({ claim: CLAIM, ok: true })
    expect(r.detail).toMatch(/NRAS-verified/)
  })

  it('failure: attestation verdict surfaced as ok:false', async () => {
    const stub: GpuVerifyFn = async () => ({ ok: false, detail: 'NRAS overall attestation result was not success' })
    const r = await verifyWith(stub)
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/overall attestation result/)
  })

  it('nonce mismatch surfaces as a failure', async () => {
    const stub: GpuVerifyFn = async () => ({ ok: false, detail: 'NRAS EAR nonce does not match this attestation round' })
    const r = await verifyWith(stub)
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/nonce/)
  })

  it('fails closed on missing evidence WITHOUT invoking the verifier', async () => {
    const stub = vi.fn<GpuVerifyFn>(async () => ({ ok: true, detail: 'should not run' }))
    // Build the input directly so evidence is absent. A default parameter would mask it.
    const r = await makeGpuNvidiaCap(stub).verify({ nonce: NONCE, peerId: 'a'.repeat(40) })
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/no GPU CC evidence/)
    expect(stub).not.toHaveBeenCalled()
  })

  it('marks network/service errors [transient] in the detail', async () => {
    const stub: GpuVerifyFn = async () => ({ ok: false, transient: true, detail: 'NRAS request failed: fetch error' })
    const r = await verifyWith(stub)
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/^\[transient\]/)
  })
})

describe('NRAS nonce derives from the provider quote binding', () => {
  it('submits the derived gpuNonce when the provider quote declares a scheme (Chutes)', async () => {
    const pubkey = Buffer.from(randomBytes(32)).toString('base64')
    const providerEv = encodeTeeTdxEvidence(new Uint8Array(randomBytes(64)), undefined, {
      scheme: 'nonce-pubkey-sha256-v1', ingredients: { e2ePubkey: pubkey },
    })
    let seen: Uint8Array | undefined
    const stub: GpuVerifyFn = async (_ev, nonce) => { seen = nonce; return { ok: true, detail: 'ok' } }
    await makeGpuNvidiaCap(stub).verify({
      nonce: NONCE, peerId: 'a'.repeat(40), evidence: EVIDENCE,
      evidenceBundle: { [PROVIDER_TEE_CAP_ID]: providerEv },
    })
    const derived = noncePubkeySha256V1.gpuNonce(NONCE, { e2ePubkey: pubkey })
    expect(seen && Buffer.from(seen).equals(Buffer.from(derived))).toBe(true)
    expect(seen && Buffer.from(seen).equals(Buffer.from(NONCE))).toBe(false)
  })

  it('submits the raw round nonce when no provider binding scheme is present', async () => {
    let seen: Uint8Array | undefined
    const stub: GpuVerifyFn = async (_ev, nonce) => { seen = nonce; return { ok: true, detail: 'ok' } }
    await makeGpuNvidiaCap(stub).verify({ nonce: NONCE, peerId: 'a'.repeat(40), evidence: EVIDENCE })
    expect(seen && Buffer.from(seen).equals(Buffer.from(NONCE))).toBe(true)
  })
})

describe('gpu mode dispatch', () => {
  it('localGpuVerify returns a clear not-implemented error (offline path reserved)', async () => {
    const r = await localGpuVerify(EVIDENCE, NONCE)
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/offline GPU verification not yet implemented/)
  })

  it('defaultGpuVerify honours ANTSEED_VERIFIER_GPU_MODE=local', async () => {
    const prev = process.env.ANTSEED_VERIFIER_GPU_MODE
    process.env.ANTSEED_VERIFIER_GPU_MODE = 'local'
    try {
      const r = await defaultGpuVerify(EVIDENCE, NONCE)
      expect(r.detail).toMatch(/not yet implemented/)
    } finally {
      if (prev === undefined) delete process.env.ANTSEED_VERIFIER_GPU_MODE
      else process.env.ANTSEED_VERIFIER_GPU_MODE = prev
    }
  })
})

describe('a GPU mode that cannot check anything', () => {
  afterEach(() => vi.unstubAllEnvs())

  it("casts no lower vote: the buyer's own setting says nothing about the seller, and the error names it", async () => {
    for (const [mode, error] of [
      ['local', 'offline GPU verification not yet implemented (ANTSEED_VERIFIER_GPU_MODE=local)'],
      ['nrsa', 'unknown ANTSEED_VERIFIER_GPU_MODE "nrsa" (expected "nras" or "local")'],
    ] as const) {
      vi.stubEnv('ANTSEED_VERIFIER_GPU_MODE', mode)
      const gpu = await makeGpuNvidiaCap().verify({ nonce: NONCE, peerId: 'a'.repeat(40), evidence: EVIDENCE }) as ClaimResult
      expect(gpu.ok).toBe(false)
      const verdict = teeLevelFromVerify({ ok: true, claims: [
        { claim: claimId(NODE_TEE_CAP_ID), ok: true, detail: `Antseed TEE seller image (sha256:${'ab'.repeat(32)})` },
        { claim: claimId(SELLER_BOUND_CAP_ID), ok: true },
        { claim: claimId(PROVIDER_TEE_CAP_ID), ok: true, detail: 'genuine Intel TDX quote; bound to this round (antseed-rd-v1)' },
        gpu,
      ] })
      expect(verdict, mode).toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
      expect(verdict.reason).toContain(error)
    }
  })
})

describe('collect (evidence off the provider route)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('throws (cap not offered) when url or field is unconfigured', async () => {
    const cap = makeGpuNvidiaCap()
    await expect(cap.collect!({ nonce: NONCE, peerId: 'a'.repeat(40), config: {} })).rejects.toThrow(/not offered/)
  })

  it('fetches the GPU field and preserves its JSON shape (with {nonce} substitution)', async () => {
    const gpuEvidence: NvidiaGpuEvidence = { arch: 'HOPPER', evidence_list: [{ evidence: 'e', certificate: 'c' }] }
    let seenUrl = ''
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      seenUrl = u
      return { ok: true, status: 200, json: async () => ({ gpu_evidence: gpuEvidence }) }
    }))
    const cap = makeGpuNvidiaCap()
    const out = await cap.collect!({
      nonce: NONCE,
      peerId: 'a'.repeat(40),
      config: { [gpuConfigKey('url')]: 'https://prov.example/ev/{nonce}', [gpuConfigKey('field')]: 'gpu_evidence' },
    })
    expect(seenUrl).toBe(`https://prov.example/ev/${HEX}`)
    expect(JSON.parse(new TextDecoder().decode(out))).toEqual(gpuEvidence)
  })
})

/**
 * Exercise the NRAS seam without the network. A real evidence blob passes through
 * buildNrasRequest, the injected submit, and real jose EAR verification with a test key.
 * This proves the submit is mockable and the request shape is correct, and it exercises
 * the real signature, claim, and nonce path.
 */
describe('makeNrasGpuVerify (injected submit + getKey)', () => {
  let priv: CryptoKey
  let pub: CryptoKey
  let getKey: JWTVerifyGetKey

  beforeAll(async () => {
    ;({ privateKey: priv, publicKey: pub } = await generateKeyPair('ES256'))
    getKey = (async () => pub) as unknown as JWTVerifyGetKey
  })

  it('submits the built request and verifies the returned EAR', async () => {
    const evidence: NvidiaGpuEvidence = { arch: 'HOPPER', evidence_list: [{ evidence: 'ev', certificate: 'ce' }] }
    const evidenceBytes = new TextEncoder().encode(JSON.stringify(evidence))

    let submitted: NrasRequest | undefined
    const submit = async (_url: string, body: NrasRequest) => {
      submitted = body
      const overall = await new SignJWT({ 'x-nvidia-overall-att-result': true, eat_nonce: body.nonce })
        .setProtectedHeader({ alg: 'ES256' }).sign(priv)
      const device = await new SignJWT({ measres: 'success', eat_nonce: body.nonce })
        .setProtectedHeader({ alg: 'ES256' }).sign(priv)
      return [overall, { 'GPU-0': device }]
    }

    const verify = makeNrasGpuVerify({ submit, getKey })
    const r = await verify(evidenceBytes, NONCE)
    expect(r.ok).toBe(true)
    expect(submitted).toMatchObject({ nonce: HEX, arch: 'HOPPER' })
    expect(submitted!.evidence_list).toEqual(evidence.evidence_list)
  })

  it('marks a NRAS submit failure as transient, except when NRAS judged the evidence (400, 422)', async () => {
    const evidence = new TextEncoder().encode(JSON.stringify({ arch: 'HOPPER', evidence_list: [{ evidence: 'e', certificate: 'c' }] }))
    for (const err of ['ECONNREFUSED', 'NRAS returned HTTP 503', 'NRAS returned HTTP 429', 'NRAS returned HTTP 408', 'NRAS returned HTTP 401', 'NRAS returned HTTP 403']) {
      const r = await makeNrasGpuVerify({ submit: async () => { throw new Error(err) }, getKey })(evidence, NONCE)
      expect(r.ok).toBe(false)
      expect(r.transient).toBe(true)
      expect(r.detail).toMatch(/NRAS request failed/)
    }
    const rejected = await makeNrasGpuVerify({ submit: async () => { throw new Error('NRAS returned HTTP 400') }, getKey })(evidence, NONCE)
    expect(rejected.ok).toBe(false)
    expect(rejected.transient).toBeUndefined()
    expect(rejected.detail).toMatch(/NRAS request failed: NRAS returned HTTP 400/)
  })

  it('an NRAS answer that cannot be read is transient, never a judged GPU failure', async () => {
    const evidence = new TextEncoder().encode(JSON.stringify({ arch: 'HOPPER', evidence_list: [{ evidence: 'e', certificate: 'c' }] }))
    for (const [answer, why] of [
      [{ message: 'maintenance' }, 'unrecognized NRAS response shape'], [null, 'unrecognized NRAS response shape'], [42, 'unrecognized NRAS response shape'],
      [[], 'NRAS response contained no EAR token'], [[{}], 'NRAS response contained no EAR token'],
    ] as const) {
      const cap = makeGpuNvidiaCap(makeNrasGpuVerify({ submit: async () => answer, getKey }))
      const gpu = await cap.verify({ nonce: NONCE, peerId: 'a'.repeat(40), evidence }) as ClaimResult
      expect(gpu).toMatchObject({ claim: CLAIM, ok: false })
      expect(gpu.detail).toContain(`[transient] NRAS answer could not be read: ${why}`)
      expect(teeLevelFromVerify({ ok: true, claims: [
        { claim: claimId(NODE_TEE_CAP_ID), ok: true, detail: `Antseed TEE seller image (sha256:${'ab'.repeat(32)})` },
        { claim: claimId(SELLER_BOUND_CAP_ID), ok: true },
        gpu,
      ] })).toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
    }
  })

  it('valid GPU evidence that fails only because the provider quote with its nonce is missing leaves a NODE without upstream evidence', async () => {
    const pubkey = Buffer.from(randomBytes(32)).toString('base64')
    const signed = Buffer.from(noncePubkeySha256V1.gpuNonce(NONCE, { e2ePubkey: pubkey })).toString('hex')
    const jwt = (claims: Record<string, unknown>) => new SignJWT({ ...claims, eat_nonce: signed }).setProtectedHeader({ alg: 'ES256' }).sign(priv)
    const quote = encodeTeeTdxEvidence(new Uint8Array(randomBytes(64)), undefined, { scheme: 'nonce-pubkey-sha256-v1', ingredients: { e2ePubkey: pubkey } })
    const evidence = new TextEncoder().encode(JSON.stringify({ arch: 'HOPPER', evidence_list: [{ evidence: 'e', certificate: 'c' }] }))
    const node = [
      { claim: claimId(NODE_TEE_CAP_ID), ok: true, detail: `Antseed TEE seller image (sha256:${'ab'.repeat(32)})` },
      { claim: claimId(SELLER_BOUND_CAP_ID), ok: true },
    ]
    const nras = {
      'the nonce does not match': async () => [await jwt({ 'x-nvidia-overall-att-result': true }), {}],
      'no overall success': async (_url: string, body: NrasRequest) => [await jwt({ 'x-nvidia-overall-att-result': body.nonce === signed }), {}],
      'the request is refused': async (_url: string, body: NrasRequest) => {
        if (body.nonce !== signed) throw new Error('NRAS returned HTTP 400')
        return [await jwt({ 'x-nvidia-overall-att-result': true }), {}]
      },
    }
    for (const [name, submit] of Object.entries(nras)) {
      const cap = makeGpuNvidiaCap(makeNrasGpuVerify({ submit, getKey }))
      const input = { nonce: NONCE, peerId: 'a'.repeat(40), evidence }
      expect(await cap.verify({ ...input, evidenceBundle: { [PROVIDER_TEE_CAP_ID]: quote } }), name).toMatchObject({ ok: true })
      const gpu = await cap.verify(input) as ClaimResult
      expect(gpu.ok, name).toBe(false)
      expect(teeLevelFromVerify({ ok: true, claims: [...node, gpu] }), name)
        .toMatchObject({ level: TEE_LEVEL.NODE, inconclusive: false, upstreamAbsent: true })
    }
  })

  it('fails closed on malformed GPU evidence before any submit', async () => {
    const submit = vi.fn(async () => 'unused')
    const r = await makeNrasGpuVerify({ submit, getKey })(new TextEncoder().encode('not json'), NONCE)
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/invalid GPU evidence/)
    expect(submit).not.toHaveBeenCalled()
  })
})
