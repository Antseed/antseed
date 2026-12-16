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
      'quote verification failed: fetch failed',
      'quote verification failed: connect ETIMEDOUT 10.0.0.1:443',
    ]) {
      expect(teeLevelFromVerify({ ok: false, claims: [node(false, detail)] })).toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
    }
    expect(teeLevelFromVerify({ ok: false, claims: [] })).toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
    expect(teeLevelFromVerify({ ok: true, claims: [node(true, 'genuine Intel TDX quote; MRTD 00…'), bound(true)] }))
      .toMatchObject({ level: TEE_LEVEL.NONE, inconclusive: true })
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
