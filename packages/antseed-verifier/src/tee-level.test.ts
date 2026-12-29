import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { TEE_LEVEL, imageDigestBytes32, teeLevelFromVerify } from './tee-level.js'
import { GPU_CAP_ID } from './caps/gpu-nvidia.js'
import { sellerBoundCapability } from './caps/seller-bound.js'
import { NODE_TEE_CAP_ID, PROVIDER_TEE_CAP_ID } from './caps/tee-tdx.js'
import { claimId } from './shared.js'

const DIGEST = 'ab'.repeat(32)
const node = (ok: boolean, detail = `genuine Intel TDX quote (TCB UpToDate); Antseed TEE seller image 0.0.0-test (sha256:${DIGEST}) on dstack test, bound to this connection; bound to this round (antseed-rd-v1)`) =>
  ({ claim: claimId(NODE_TEE_CAP_ID), ok, detail })
const bound = (ok: boolean, detail?: string) => ({ claim: claimId(sellerBoundCapability.id), ok, ...(detail ? { detail } : {}) })
const BOUND_QUOTE = 'genuine Intel TDX quote (TCB UpToDate); MRTD 0011223344556677…; bound to this round (nonce-pubkey-sha256-v1)'
const provider = (ok: boolean, detail = ok ? BOUND_QUOTE : undefined) => ({ claim: claimId(PROVIDER_TEE_CAP_ID), ok, ...(detail ? { detail } : {}) })
const gpu = (ok: boolean, detail?: string) => ({ claim: claimId(GPU_CAP_ID), ok, ...(detail ? { detail } : {}) })
const PCK_URL = 'https://pccs.phala.network/sgx/certification/v4/pckcert?encrypted_ppid=deadbeef'

describe('teeLevelFromVerify', () => {
  it('NODE for an approved node image bound to the seller without an attested upstream', () => {
    const verdict = teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), provider(false)] })
    expect(verdict).toMatchObject({ level: TEE_LEVEL.NODE, imageDigest: `0x${DIGEST}`, inconclusive: false })
  })

  it('FULL_STACK only when the node, seller-bound, provider TDX quote and GPUs are all attested', () => {
    expect(teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), provider(true), gpu(true)] }).level).toBe(TEE_LEVEL.FULL_STACK)
    expect(teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), provider(true), gpu(false)] }).level).toBe(TEE_LEVEL.NODE)
    expect(teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), gpu(true)] }).level).toBe(TEE_LEVEL.NODE)
  })

  it('NODE, not FULL_STACK, when the provider quote is not bound to this round: it may be old or borrowed', () => {
    const unbound = 'genuine Intel TDX quote (TCB UpToDate); MRTD 0011223344556677…; freshness/instance binding NOT verified (no report_data scheme declared)'
    const verdict = teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), provider(true, unbound), gpu(true)] })
    expect(verdict).toMatchObject({ level: TEE_LEVEL.NODE, inconclusive: false, upstreamAbsent: false })
    expect(verdict.reason).toMatch(/not bound to this round/)
  })

  it('says when a NODE rests on upstream evidence the seller did not send, not on evidence that failed', () => {
    const absent = (claims: Array<ReturnType<typeof node>>) => teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), ...claims] }).upstreamAbsent
    expect(absent([])).toBe(true)
    expect(absent([provider(true)])).toBe(true)
    expect(absent([gpu(true)])).toBe(true)
    expect(absent([provider(false, 'seller returned no TDX quote'), gpu(false, 'seller returned no GPU CC evidence')])).toBe(true)
    expect(absent([provider(true), gpu(false, 'NRAS overall attestation result was not success')])).toBe(false)
    expect(absent([provider(false, 'TCB status not acceptable: OutOfDate')])).toBe(false)
  })

  it('without a provider quote, a GPU failure that can come from the nonce the quote would have named is no judgement', () => {
    const verdictOf = (claims: Array<ReturnType<typeof node>>) => teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), ...claims] })
    const nonceDependent = [
      'NRAS EAR nonce does not match this attestation round',
      'NRAS overall attestation result was not success',
      'NRAS request failed: NRAS returned HTTP 400',
      'NRAS request failed: NRAS returned HTTP 422',
    ]
    for (const detail of nonceDependent) {
      for (const missing of [[], [provider(false, 'seller returned no TDX quote')]]) {
        expect(verdictOf([...missing, gpu(false, detail)]), detail).toMatchObject({ level: TEE_LEVEL.NODE, inconclusive: false, upstreamAbsent: true })
      }
      // With the quote, the GPU evidence was checked against the right nonce.
      expect(verdictOf([provider(true), gpu(false, detail)]).upstreamAbsent, detail).toBe(false)
      expect(verdictOf([provider(false, 'TCB status not acceptable: OutOfDate'), gpu(false, detail)]).upstreamAbsent, detail).toBe(false)
    }
    // These failures are the same whatever the nonce.
    for (const detail of [
      'a GPU reported confidential-compute mode disabled',
      'EAR signature verification failed: signature verification failed',
      'invalid GPU evidence: "NRAS overall attestation result was not success" is not valid JSON',
    ]) expect(verdictOf([gpu(false, detail)]).upstreamAbsent, detail).toBe(false)
  })

  it('inconclusive NONE when the node quote passes but seller-bound is missing or failed', () => {
    expect(teeLevelFromVerify({ ok: true, claims: [node(true), provider(true), gpu(true)] }))
      .toMatchObject({ level: TEE_LEVEL.NONE, imageDigest: null, inconclusive: true })
    expect(teeLevelFromVerify({ ok: false, claims: [node(true), bound(false, 'signer 1111… does not match peer aaaa…')] }))
      .toMatchObject({ level: TEE_LEVEL.NONE, imageDigest: null, inconclusive: true, reason: 'signer 1111… does not match peer aaaa…' })
    expect(teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), bound(false, 'duplicate mismatch'), provider(true), gpu(true)] }))
      .toMatchObject({ level: TEE_LEVEL.NONE, imageDigest: null, inconclusive: true })
  })

  it('an affirmative NONE when a judged quote fails its checks', () => {
    for (const detail of [
      'TCB status not acceptable: OutOfDate',
      'quote verification failed: bad signature',
      'genuine Intel TDX hardware, but not an approved TEE seller build: unknown image',
      'TDX debug mode is enabled',
    ]) {
      expect(teeLevelFromVerify({ ok: false, claims: [node(false, detail), provider(true), gpu(true)] }))
        .toMatchObject({ level: TEE_LEVEL.NONE, imageDigest: null, reason: detail, inconclusive: false })
    }
  })

  it('an inconclusive NONE when the round could not judge a quote: never a revocation vote', () => {
    for (const detail of [
      'attestation request failed: peer unreachable',
      'attestation service returned HTTP 502',
      'malformed attestation response: Unexpected token',
      'seller returned no TDX quote',
      'TDX quote was not verified',
      'no connection binding: TEE attestation needs an encrypted TCP connection to the seller',
      'quote verification failed: fetch failed',
      'quote verification failed: connect ETIMEDOUT 10.0.0.1:443',
    ]) {
      expect(teeLevelFromVerify({ ok: false, claims: [node(false, detail)] })).toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
    }
    expect(teeLevelFromVerify({ ok: false, claims: [] })).toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
    expect(teeLevelFromVerify({ ok: true, claims: [node(true, 'genuine Intel TDX quote; MRTD 00…'), bound(true)] }))
      .toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
  })

  it('an inconclusive NONE when the DCAP collateral service is throttled, failing or unreachable', () => {
    for (const error of [
      'Failed to fetch PCK CRL: 503',
      'Failed to fetch TCB info: 502',
      'Failed to fetch QE identity: 429',
      `Failed to fetch PCK certificate from ${PCK_URL}: 503`,
      'Failed to fetch https://certificates.example/root.crl: 500',
      'Failed to fetch PCK CRL: 408',
      'Failed to fetch TCB info: 403',
      'Failed to fetch QE identity: 401',
      `Failed to fetch PCK certificate from ${PCK_URL}: 408`,
      `Failed to fetch PCK certificate from ${PCK_URL}: 400`,
      // Files every platform shares: a 404 there says nothing about this one.
      'Failed to fetch PCK CRL: 404',
      'Failed to fetch QE identity: 404',
      'Failed to fetch https://certificates.example/root.crl: 404',
      'Missing SGX-PCK-CRL-Issuer-Chain',
      'Missing TCB-Info-Issuer-Chain',
      'connect EHOSTUNREACH 10.0.0.1:443',
      'connect ENETUNREACH 10.0.0.1:443',
      'network error',
      // A 200 with data that is out of date, or a wrong clock on the auditor's side.
      'TCBInfo expired',
      'TCBInfo issue date is in the future',
      'QE Identity expired',
      'QE Identity issue date is in the future',
    ]) {
      const detail = `quote verification failed: ${error}`
      expect(teeLevelFromVerify({ ok: false, claims: [node(false, detail)] }), error)
        .toMatchObject({ level: TEE_LEVEL.NONE, reason: detail, inconclusive: true })
    }
  })

  it("an affirmative NONE when the collateral service answered that it does not know the quote's platform", () => {
    for (const error of [
      // The service's own host name contains ".network", and the seller's bytes are in the query.
      `Failed to fetch PCK certificate from ${PCK_URL}: 404`,
      'Failed to fetch TCB info: 404',
    ]) {
      const detail = `quote verification failed: ${error}`
      expect(teeLevelFromVerify({ ok: false, claims: [node(false, detail)] }), error)
        .toMatchObject({ level: TEE_LEVEL.NONE, reason: detail, inconclusive: false })
    }
  })

  it("classifies the errors dcap-qvl really throws for a quote that names its platform by encrypted PPID", async () => {
    const mod = await import('@phala/dcap-qvl')
    const dcap = (mod as typeof mod & { default?: typeof mod }).default ?? mod
    const zeros = (length: number) => Buffer.alloc(length)
    vi.spyOn(dcap.Quote, 'parse').mockReturnValue({
      innerCertType: () => 3,
      encryptedPpidParams: () => ({ qeid: zeros(16), encryptedPpid: zeros(384), cpusvn: zeros(16), pcesvn: 0, pceid: zeros(2) }),
    } as never)
    let answer: (res: ServerResponse) => void = () => undefined
    const server = createServer((_req, res) => answer(res))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const verdictFor = async (next: typeof answer) => {
      answer = next
      const error = await dcap.getCollateralAndVerify(Buffer.alloc(0), url).then(() => { throw new Error('verified') }, (err: Error) => err)
      return teeLevelFromVerify({ ok: false, claims: [node(false, `quote verification failed: ${error.message}`)] })
    }
    try {
      const unknown = await verdictFor((res) => res.writeHead(404).end())
      expect(unknown.reason).toMatch(/^quote verification failed: Failed to fetch PCK certificate from http:.*: 404$/)
      expect(unknown.inconclusive).toBe(false)
      for (const outage of [
        (res: ServerResponse) => res.writeHead(503).end(),
        (res: ServerResponse) => res.writeHead(408).end(),
        (res: ServerResponse) => res.socket!.destroy(),
        // The answer is cut off halfway.
        (res: ServerResponse) => {
          res.writeHead(200, { 'content-length': '500', 'SGX-PCK-Certificate-Issuer-Chain': 'chain' })
          res.write('partial', () => res.socket!.destroy())
        },
      ]) {
        const verdict = await verdictFor(outage)
        expect(verdict.inconclusive, verdict.reason).toBe(true)
      }
    } finally {
      vi.restoreAllMocks()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('inconclusive, never NODE, when an outage kept the provider or GPU check from a verdict', () => {
    for (const claims of [
      [provider(true), gpu(false, '[transient] NRAS request failed: 503')],
      [gpu(false, '[transient] NRAS request failed: 503')],
      [provider(true), gpu(false, 'EAR signature verification failed: Expected 200 OK from the JSON Web Key Set HTTP response')],
      [provider(true), gpu(false, 'EAR signature verification failed: request timed out')],
      [provider(false, 'quote verification failed: Failed to fetch PCK CRL: 503'), gpu(true)],
      [provider(false, 'quote verification failed: Failed to fetch TCB info: 408'), gpu(true)],
      [provider(false, 'quote verification failed: fetch failed')],
    ]) {
      const verdict = teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), ...claims] })
      expect(verdict, JSON.stringify(claims)).toMatchObject({ level: TEE_LEVEL.NONE, imageDigest: null, inconclusive: true })
      expect(verdict.reason).toContain(claims.find((claim) => !claim.ok)!.detail)
    }
  })

  it('NODE when the provider quote was judged and failed, whatever kept the GPU check from a verdict', () => {
    for (const outage of [
      '[transient] offline GPU verification not yet implemented (ANTSEED_VERIFIER_GPU_MODE=local)',
      '[transient] NRAS answer could not be read: NRAS response contained no EAR token',
      '[transient] NRAS request failed: NRAS returned HTTP 503',
      'EAR signature verification failed: request timed out',
    ]) {
      const verdictOf = (claims: Array<ReturnType<typeof node>>) => teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), ...claims, gpu(false, outage)] })
      for (const failed of ['TCB status not acceptable: OutOfDate', `quote verification failed: Failed to fetch PCK certificate from ${PCK_URL}: 404`]) {
        expect(verdictOf([provider(false, failed)]), `${failed} / ${outage}`)
          .toMatchObject({ level: TEE_LEVEL.NODE, imageDigest: `0x${DIGEST}`, inconclusive: false, upstreamAbsent: false })
      }
      // FULL_STACK is still possible: the provider passed, sent no quote, or could not be judged either.
      for (const claims of [
        [provider(true)],
        [],
        [provider(false, 'seller returned no TDX quote')],
        [provider(false, 'TDX quote was not verified')],
        [provider(false, 'quote verification failed: fetch failed')],
      ]) {
        expect(verdictOf(claims), `${JSON.stringify(claims)} / ${outage}`).toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
      }
    }
  })

  it('NODE when the provider and GPU claims are absent, or were judged and failed', () => {
    for (const claims of [
      [],
      [provider(true)],
      [provider(true), gpu(false, 'GPU evidence invalid')],
      [provider(true), gpu(false, 'EAR signature verification failed: signature verification failed')],
      // The seller's own bytes, quoted by the JSON parser, cannot dress the failure up as an outage.
      [provider(true), gpu(false, 'invalid GPU evidence: Unexpected token \'e\', "fetch failed" is not valid JSON')],
      [provider(false, `quote verification failed: Failed to fetch PCK certificate from ${PCK_URL}: 404`), gpu(true)],
      // What a NODE-only seller gets from a host that requires the provider claim.
      [provider(false, 'seller returned no TDX quote')],
    ]) {
      expect(teeLevelFromVerify({ ok: true, claims: [node(true), bound(true), ...claims] }), JSON.stringify(claims))
        .toMatchObject({ level: TEE_LEVEL.NODE, imageDigest: `0x${DIGEST}`, inconclusive: false })
    }
  })

  it('reads an image digest in upper-case hex as the same bytes32', () => {
    const verdict = teeLevelFromVerify({ ok: true, claims: [node(true, `Antseed TEE seller image (sha256:${DIGEST.toUpperCase()})`), bound(true)] })
    expect(verdict).toMatchObject({ level: TEE_LEVEL.NODE, imageDigest: imageDigestBytes32(`sha256:${DIGEST}`) })
  })

  it('an inconclusive NONE when the Confidential Space signing keys could not be fetched', () => {
    for (const error of [
      'Expected 200 OK from the JSON Web Key Set HTTP response',
      'Failed to parse the JSON Web Key Set HTTP response as JSON',
      'JSON Web Key Set malformed',
      'request timed out',
      'Timeout was reached',
      'fetch failed',
      'connect ECONNREFUSED 127.0.0.1:443',
      'read ECONNRESET',
      'getaddrinfo ENOTFOUND www.googleapis.com',
      'getaddrinfo EAI_AGAIN www.googleapis.com',
      'socket hang up',
      'key server returned HTTP 503',
    ]) {
      const detail = `Confidential Space token verification failed: ${error}`
      expect(teeLevelFromVerify({ ok: false, claims: [node(false, detail)] }), error)
        .toMatchObject({ level: TEE_LEVEL.NONE, reason: detail, inconclusive: true })
    }
  })

  it('an affirmative NONE when a Confidential Space token was checked and rejected', () => {
    for (const error of [
      'signature verification failed',
      '"exp" claim timestamp check failed',
      'unexpected "iss" claim value',
      'unexpected "aud" claim value',
      'Invalid Compact JWS',
      'no applicable key found in the JSON Web Key Set',
      'multiple matching keys found in the JSON Web Key Set',
      'Unsupported "alg" value for a JSON Web Key Set',
      // The seller picks the quoted name, so it cannot dress a rejection up as a network failure.
      'Extension Header Parameter "fetch failed" is not recognized',
    ]) {
      const detail = `Confidential Space token verification failed: ${error}`
      expect(teeLevelFromVerify({ ok: false, claims: [node(false, detail)] }), error)
        .toMatchObject({ level: TEE_LEVEL.NONE, reason: detail, inconclusive: false })
    }
  })

  it("classifies the errors jose's remote key set really throws", async () => {
    const jose = await import('jose')
    const { privateKey } = await jose.generateKeyPair('RS256')
    const token = await new jose.SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'unpublished' }).sign(privateKey)
    const verdictFor = async (fetchKeys: () => Promise<Response>) => {
      const keys = jose.createRemoteJWKSet(new URL('https://keys.example/jwks'), { [jose.customFetch]: fetchKeys })
      const error = await jose.jwtVerify(token, keys).then(() => { throw new Error('verified') }, (err: Error) => err)
      return teeLevelFromVerify({ ok: false, claims: [node(false, `Confidential Space token verification failed: ${error.message}`)] })
    }
    expect((await verdictFor(async () => new Response('', { status: 503 }))).inconclusive).toBe(true)
    expect((await verdictFor(async () => new Response('<html>'))).inconclusive).toBe(true)
    expect((await verdictFor(async () => Response.json({}))).inconclusive).toBe(true)
    expect((await verdictFor(async () => { throw new TypeError('fetch failed') })).inconclusive).toBe(true)
    expect((await verdictFor(async () => { throw new DOMException('aborted', 'TimeoutError') })).inconclusive).toBe(true)
    // The keys arrived and none is the one the token names.
    expect((await verdictFor(async () => Response.json({ keys: [] }))).inconclusive).toBe(false)
  })

  it('reads each claim by its own ok, not the overall verdict', () => {
    expect(teeLevelFromVerify({ ok: false, claims: [node(true), bound(true)] }).level).toBe(TEE_LEVEL.NODE)
  })
})

describe('imageDigestBytes32', () => {
  it('turns a sha256 image digest into bytes32 hex', () => {
    expect(imageDigestBytes32(`sha256:${DIGEST}`)).toBe(`0x${DIGEST}`)
    expect(() => imageDigestBytes32('sha256:12')).toThrow(/not a sha256 image digest/)
    expect(() => imageDigestBytes32(`sha256:${DIGEST}a`)).toThrow(/not a sha256 image digest/)
  })
})

describe('the tee-level entry point', () => {
  it('loads nothing at runtime but the claim ids, so a host can import it without the quote-verification stack', async () => {
    const { readFile } = await import('node:fs/promises')
    const runtimeImports = (source: string) => [...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gm)].map((match) => match[1])
    expect(runtimeImports(await readFile(new URL('./tee-level.ts', import.meta.url), 'utf8'))).toEqual(['./claim-ids.js'])
    expect(runtimeImports(await readFile(new URL('./claim-ids.ts', import.meta.url), 'utf8'))).toEqual([])
  })

  it('reads the same claim ids the caps report', async () => {
    const ids = await import('./claim-ids.js')
    expect([ids.NODE_TEE_CAP_ID, ids.SELLER_BOUND_CAP_ID, ids.PROVIDER_TEE_CAP_ID, ids.GPU_CAP_ID])
      .toEqual([NODE_TEE_CAP_ID, sellerBoundCapability.id, PROVIDER_TEE_CAP_ID, GPU_CAP_ID])
    expect(ids.claimId(NODE_TEE_CAP_ID)).toBe(claimId(NODE_TEE_CAP_ID))
  })
})
