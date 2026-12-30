import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest'
import { randomBytes } from 'node:crypto'
import { SignJWT, exportJWK, generateKeyPair, type JWTVerifyGetKey } from 'jose'
import {
  makeGpuNvidiaCap,
  makeNrasGpuVerify,
  gpuConfigKey,
  localGpuVerify,
  defaultGpuVerify,
  type GpuVerifyFn,
} from './gpu-nvidia.js'
import type { NrasRequest, NvidiaGpuEvidence } from '../nras.js'
import { claimId } from '../shared.js'
import type { ClaimResult } from '../antseed-node-types.js'
import type { VerifyRound } from '../capability.js'
import { encodeTeeTdxEvidence, PROVIDER_TEE_CAP_ID } from './tee-tdx.js'
import { noncePubkeySha256V1 } from '../report-data.js'
import { GPUS, GPU_EVIDENCE, chutesInstance } from '../chutes-evidence.fixture.js'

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

describe('GPU evidence a chutes-workload-v1 quote commits to', () => {
  const instance = chutesInstance('1.6.2', NONCE)
  /** One round: the GPU evidence submitted, beside a provider quote that commits to `gpuEvidenceRaw`. */
  async function round(evidence: unknown, { scheme = 'chutes-workload-v1', ...over }: { scheme?: string; gpuEvidenceRaw?: unknown; responderAttestedBodyB64?: string } = {}) {
    const stub = vi.fn<GpuVerifyFn>(async () => ({ ok: true, detail: 'NRAS-verified' }))
    const ingredients = { e2ePubkey: instance.e2ePubkey, gpuEvidenceRaw: JSON.stringify(GPUS), ...over } as { e2ePubkey: string; gpuEvidenceRaw: string }
    const input = {
      nonce: NONCE, peerId: 'a'.repeat(40), round: {} as VerifyRound,
      evidence: new TextEncoder().encode(typeof evidence === 'string' ? evidence : JSON.stringify(evidence)),
      evidenceBundle: { [PROVIDER_TEE_CAP_ID]: encodeTeeTdxEvidence(instance.quote, undefined, { scheme, ingredients }) },
    }
    const claim = await makeGpuNvidiaCap(stub).verify(input) as ClaimResult
    return { claim, stub, status: input.round.providerFacts?.gpuCcStatus }
  }

  it('passes the same evidence on, under the key binding', async () => {
    const { claim, stub, status } = await round(GPU_EVIDENCE)
    expect(claim.ok).toBe(true)
    expect(status).toBe('passed')
    expect(Buffer.from(stub.mock.calls[0]![1]).equals(instance.n)).toBe(true)
  })

  it.each([
    ['other evidence', { ...GPU_EVIDENCE, evidence_list: [{ ...GPU_EVIDENCE.evidence_list[0], evidence: 'b3RoZXI=' }, GPU_EVIDENCE.evidence_list[1]] }],
    ['another certificate', { ...GPU_EVIDENCE, evidence_list: [{ ...GPU_EVIDENCE.evidence_list[0], certificate: 'b3RoZXI=' }, GPU_EVIDENCE.evidence_list[1]] }],
    ['another architecture', { ...GPU_EVIDENCE, arch: 'BLACKWELL' }],
    ['another order', { ...GPU_EVIDENCE, evidence_list: [...GPU_EVIDENCE.evidence_list].reverse() }],
    ['fewer GPUs', { ...GPU_EVIDENCE, evidence_list: GPU_EVIDENCE.evidence_list.slice(1) }],
    ['more GPUs', { ...GPU_EVIDENCE, evidence_list: [...GPU_EVIDENCE.evidence_list, GPU_EVIDENCE.evidence_list[0]] }],
  ])('fails %s than the quote commits to, without asking NVIDIA', async (_name, evidence) => {
    const { claim, stub, status } = await round(evidence)
    expect(claim).toMatchObject({ ok: false, detail: 'GPU evidence does not match the signed GPU evidence committed in the provider TDX quote' })
    expect(status).toBe('failed')
    expect(stub).not.toHaveBeenCalled()
  })

  it('compares with the evidence in the signed body when it is not sent beside it', async () => {
    const slim = { gpuEvidenceRaw: undefined, responderAttestedBodyB64: instance.raw.attested_body as string }
    expect(await round(GPU_EVIDENCE, slim)).toMatchObject({ claim: { ok: true }, status: 'passed' })
    const { claim, stub, status } = await round({ ...GPU_EVIDENCE, evidence_list: GPU_EVIDENCE.evidence_list.slice(1) }, slim)
    expect(claim).toMatchObject({ ok: false, detail: expect.stringMatching(/does not match the signed GPU evidence/) })
    expect([status, stub.mock.calls.length]).toEqual(['failed', 0])
    expect((await round(GPU_EVIDENCE, { ...slim, responderAttestedBodyB64: 'AAAA' })).claim.ok).toBe(false)
  })

  it('fails, without asking NVIDIA, beside provider evidence that cannot be read', async () => {
    const stub = vi.fn<GpuVerifyFn>(async () => ({ ok: true, detail: 'NRAS-verified' }))
    const input = {
      nonce: NONCE, peerId: 'a'.repeat(40), round: {} as VerifyRound, evidence: new TextEncoder().encode(JSON.stringify(GPU_EVIDENCE)),
      evidenceBundle: { [PROVIDER_TEE_CAP_ID]: new TextEncoder().encode('nonsense') },
    }
    expect(await makeGpuNvidiaCap(stub).verify(input)).toMatchObject({ ok: false, detail: expect.stringMatching(/provider TDX evidence cannot be read/) })
    expect(input.round.providerFacts?.gpuCcStatus).toBe('failed')
    expect(stub).not.toHaveBeenCalled()
  })

  it('fails evidence that cannot be compared', async () => {
    const twice = JSON.stringify(GPU_EVIDENCE).replace('{', '{"arch":"BLACKWELL",')
    for (const evidence of ['nonsense', '{}', 'null', twice]) {
      const { claim, stub, status } = await round(evidence)
      expect([claim.ok, status, stub.mock.calls.length]).toEqual([false, 'failed', 0])
    }
    for (const raw of [undefined, null, 7, '', 'null', '[]', 'nonsense', '[{"arch":"HOPPER","arch":"HOPPER"}]']) {
      const { claim, stub, status } = await round(GPU_EVIDENCE, { gpuEvidenceRaw: raw })
      expect([claim.ok, status, stub.mock.calls.length], String(raw)).toEqual([false, 'failed', 0])
    }
  })

  it('compares nothing under a scheme that commits to no GPU evidence', async () => {
    expect((await round({ arch: 'HOPPER', evidence_list: [] }, { scheme: 'nonce-pubkey-sha256-v1', gpuEvidenceRaw: undefined })).claim.ok).toBe(true)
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
      return Response.json({ gpu_evidence: gpuEvidence })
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
    ;({ privateKey: priv, publicKey: pub } = await generateKeyPair('ES256', { extractable: true }))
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

  it('marks a NRAS submit failure as transient', async () => {
    const evidence = new TextEncoder().encode(JSON.stringify({ arch: 'HOPPER', evidence_list: [{ evidence: 'e', certificate: 'c' }] }))
    const submit = async () => { throw new Error('ECONNREFUSED') }
    const r = await makeNrasGpuVerify({ submit, getKey })(evidence, NONCE)
    expect(r.ok).toBe(false)
    expect(r.transient).toBe(true)
    expect(r.detail).toMatch(/NRAS request failed/)
  })

  const GPU = new TextEncoder().encode(JSON.stringify({ arch: 'HOPPER', evidence_list: [{ evidence: 'e', certificate: 'c' }] }))
  /** NRAS's answer for a request, signed by `priv` under `kid`. */
  const answer = (kid: string) => async (_url: string, body: NrasRequest) => {
    const sign = (claims: object) => new SignJWT({ ...claims, eat_nonce: body.nonce }).setProtectedHeader({ alg: 'ES256', kid }).sign(priv)
    return [await sign({ 'x-nvidia-overall-att-result': true }), { 'GPU-0': await sign({ measres: 'success' }) }]
  }

  it('fetches NVIDIA\'s keys once for all rounds', async () => {
    const jwks = { keys: [{ ...await exportJWK(pub), kid: 'k1', alg: 'ES256' }] }
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(jwks))
    try {
      const jwksUrl = 'https://jwks-once.example/keys'
      // Each round builds its own verifier, as a caller without a shared one does.
      for (let i = 0; i < 3; i += 1) expect(await makeNrasGpuVerify({ submit: answer('k1'), jwksUrl })(GPU, NONCE)).toMatchObject({ ok: true })
      expect(fetched).toHaveBeenCalledTimes(1)
      await makeNrasGpuVerify({ submit: answer('k1'), jwksUrl: 'https://jwks-other.example/keys' })(GPU, NONCE)
      expect(fetched).toHaveBeenCalledTimes(2)
      // A key the read keyset lacks is a verdict.
      const unknown = await makeNrasGpuVerify({ submit: answer('k2'), jwksUrl })(GPU, NONCE)
      expect(unknown.ok).toBe(false)
      expect(unknown.transient).toBeUndefined()
    } finally {
      fetched.mockRestore()
    }
  })

  it.each<[string, () => Promise<Response>]>([
    ['cannot be reached', async () => { throw new TypeError('fetch failed') }],
    ['answers with an error', async () => new Response('busy', { status: 503 })],
    ['answers with something that is no key set', async () => Response.json({ nope: true })],
  ])('is transient when NVIDIA\'s key service %s', async (name, reply) => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(reply)
    try {
      const verify = makeNrasGpuVerify({ submit: answer('k1'), jwksUrl: `https://jwks-down.example/${encodeURIComponent(name)}` })
      expect(await verify(GPU, NONCE)).toMatchObject({ ok: false, transient: true, detail: expect.stringMatching(/signing keys could not be fetched/) })
      // Nothing about the failure is kept: the next round asks again.
      fetched.mockImplementation(async () => Response.json({ keys: [{ ...await exportJWK(pub), kid: 'k1', alg: 'ES256' }] }))
      expect(await verify(GPU, NONCE)).toMatchObject({ ok: true })
    } finally {
      fetched.mockRestore()
    }
  })

  it('is a verdict, not transient, when the signature is another key\'s', async () => {
    const other = await generateKeyPair('ES256')
    const r = await makeNrasGpuVerify({ submit: answer('k1'), getKey: (async () => other.publicKey) as unknown as JWTVerifyGetKey })(GPU, NONCE)
    expect(r.ok).toBe(false)
    expect(r.transient).toBeUndefined()
  })

  it('fails closed on malformed GPU evidence before any submit', async () => {
    const submit = vi.fn(async () => 'unused')
    const r = await makeNrasGpuVerify({ submit, getKey })(new TextEncoder().encode('not json'), NONCE)
    expect(r.ok).toBe(false)
    expect(r.detail).toMatch(/invalid GPU evidence/)
    expect(submit).not.toHaveBeenCalled()
  })
})
