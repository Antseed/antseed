import { describe, expect, it } from 'vitest'
import { TEE_LEVEL, imageDigestBytes32, teeLevelFromVerify } from './tee-level.js'
import { GPU_CAP_ID } from './caps/gpu-nvidia.js'
import { sellerBoundCapability } from './caps/seller-bound.js'
import { NODE_TEE_CAP_ID, PROVIDER_TEE_CAP_ID } from './caps/tee-tdx.js'
import { claimId } from './shared.js'

const DIGEST = 'ab'.repeat(32)
const node = (ok: boolean, detail = `genuine Intel TDX quote (TCB UpToDate); Antseed TEE seller image 0.0.0-test (sha256:${DIGEST}) on dstack test, bound to this connection; bound to this round (antseed-rd-v1)`) =>
  ({ claim: claimId(NODE_TEE_CAP_ID), ok, detail })
const bound = (ok: boolean, detail?: string) => ({ claim: claimId(sellerBoundCapability.id), ok, ...(detail ? { detail } : {}) })
const provider = (ok: boolean) => ({ claim: claimId(PROVIDER_TEE_CAP_ID), ok })
const gpu = (ok: boolean) => ({ claim: claimId(GPU_CAP_ID), ok })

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
